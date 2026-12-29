import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Retention } from '../../src/config/retention.js';
import { openFileMover } from '../../src/files/index.js';
import type { FileMover } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History, OperationRecord } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { MCP_TOOL_NAMES, createMcpServer } from '../../src/mcp/index.js';
import type { McpDeps } from '../../src/mcp/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';
import { openTrash } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

const T0 = Date.parse('2026-01-02T03:04:05.678Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const DAYS_30: Retention = { kind: 'days', days: 30 };
const UNLIMITED: Retention = { kind: 'unlimited' };
const A_CONTENT = 'content of docs/a.txt \u2014 zzq-1\n';
const OTHER_CONTENT = 'content of docs/other.txt\n';
const PHYSICAL_DELETE_WORDS = ['purge', 'erase', 'destroy', 'unlink', 'empty', 'permanent', 'sweep', 'wipe'];

type Json = Record<string, unknown>;

interface ToolResult {
  readonly isError?: unknown;
  readonly structuredContent?: unknown;
  readonly content?: unknown;
}

interface Connection {
  readonly client: Client;
  readonly server: { close(): Promise<void> };
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Every directory and file below `root` (relative path, '/' separated) with the hash of each file. */
function snapshot(root: string): string[] {
  const lines: string[] = [];
  function walk(directory: string, prefix: string): void {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
      const absolute = path.join(directory, dirent.name);
      if (dirent.isDirectory()) {
        lines.push(`dir  ${relative}`);
        walk(absolute, relative);
      } else {
        lines.push(`file ${relative} ${sha256(fs.readFileSync(absolute))}`);
      }
    }
  }
  walk(root, '');
  return lines.sort();
}

/** The hash of every file below `root`. */
function hashesUnder(root: string): string[] {
  return snapshot(root)
    .filter((line) => line.startsWith('file '))
    .map((line) => line.slice(line.lastIndexOf(' ') + 1))
    .sort();
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The result must be a success; returns `structuredContent`. */
function expectSuccess(result: ToolResult): Json {
  expect(result.isError ?? false).toBe(false);
  expect(isObject(result.structuredContent)).toBe(true);
  return result.structuredContent as Json;
}

/** The result must be a failure of the promised shape; returns the `error` object. */
function expectToolError(result: ToolResult, code: string): Json {
  expect(result.isError).toBe(true);
  expect(isObject(result.structuredContent)).toBe(true);
  const error = (result.structuredContent as Json)['error'];
  expect(isObject(error)).toBe(true);
  expect((error as Json)['code']).toBe(code);
  expect(typeof (error as Json)['message']).toBe('string');
  return error as Json;
}

/** `content[0]` must be a text block whose JSON is the same value as `structuredContent`. */
function expectTextMirrorsStructured(result: ToolResult): void {
  expect(Array.isArray(result.content)).toBe(true);
  const first = (result.content as unknown[])[0];
  expect(isObject(first)).toBe(true);
  expect((first as Json)['type']).toBe('text');
  expect(typeof (first as Json)['text']).toBe('string');
  expect(result.structuredContent).toBeDefined();
  expect(JSON.parse((first as Json)['text'] as string)).toEqual(result.structuredContent);
}

describe('MCP のツール(createMcpServer)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledger: Ledger;
  let source: SourceRoot;
  let history: History;
  let mover: FileMover;
  let trash: Trash;
  let connections: Connection[];
  /** The one clock of the test: the time of a deletion (openTrash) and the current time (MCP). */
  let nowMs: number;

  const clock = (): Date => new Date(nowMs);

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  /** Everything below the temporary root except the ledger's own files. */
  function snapshotAll(): string[] {
    return snapshot(tempRoot).filter((line) => !line.includes(' ledger/'));
  }

  function fullDeps(retention: Retention = DAYS_30): McpDeps {
    return { trash, mover, retention, clock };
  }

  async function connect(deps: McpDeps): Promise<Client> {
    const server = createMcpServer(deps);
    const client = new Client({ name: 'filetto-test-client', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    connections.push({ client, server });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }

  async function call(client: Client, name: string, args: Json): Promise<ToolResult> {
    return (await client.callTool({ name, arguments: args })) as ToolResult;
  }

  /** The record with the largest `seq`. */
  function latestRecord(): OperationRecord {
    const records = [...history.list()].sort((left, right) => right.seq - left.seq);
    expect(records.length).toBeGreaterThan(0);
    return records[0] as OperationRecord;
  }

  async function listCopy(): Promise<Json[]> {
    return (await trash.list()).map((item) => ({ ...item }));
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-mcp-tools-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    fs.mkdirSync(path.join(sourceDir, 'docs', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'archive'));
    fs.mkdirSync(trashDir);
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'other.txt'), OTHER_CONTENT);

    nowMs = T0;
    connections = [];
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    source = await openSourceRoot(sourceDir);
    history = openHistory({ ledger, clock });
    mover = openFileMover({ source, history });
    trash = await openTrash({ source, trashPath: trashDir, ledger, clock, history });
  });

  afterEach(async () => {
    for (const { client, server } of connections) {
      try {
        await client.close();
      } catch {
        // cleanup only
      }
      try {
        await server.close();
      } catch {
        // cleanup only
      }
    }
    connections = [];
    try {
      ledger.close();
    } catch {
      // cleanup only
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[1] ツールの一覧', () => {
    it('F-001/AC-4 listTools のツールの名前の集合は MCP_TOOL_NAMES と一致する(6 つだけ)', async () => {
      const client = await connect(fullDeps());

      const { tools } = await client.listTools();

      expect([...MCP_TOOL_NAMES]).toEqual(['delete_file', 'move_file', 'restore_file', 'list_trash', 'search_documents', 'read_document']);
      expect(tools).toHaveLength(6);
      expect(tools.map((tool) => tool.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    });

    it('F-001/AC-4 各ツールは空でない description と inputSchema を持つ', async () => {
      const client = await connect(fullDeps());

      const { tools } = await client.listTools();

      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(typeof tool.description, `description of ${tool.name}`).toBe('string');
        expect((tool.description ?? '').trim(), `description of ${tool.name}`).not.toBe('');
        expect(isObject(tool.inputSchema), `inputSchema of ${tool.name}`).toBe(true);
      }
    });
  });

  describe('[2] 物理削除に当たるツールが無い', () => {
    it('F-001/AC-4 ツールの名前に、物理削除に当たる語を含むものが無い', async () => {
      const client = await connect(fullDeps());

      const { tools } = await client.listTools();

      expect(tools.length).toBeGreaterThan(0);
      const offending = tools
        .map((tool) => tool.name)
        .filter((name) => PHYSICAL_DELETE_WORDS.some((word) => name.toLowerCase().includes(word)));
      expect(offending).toEqual([]);
    });

    it('F-001/AC-4 delete_file の description は「ゴミ箱」という語を含む', async () => {
      const client = await connect(fullDeps());

      const { tools } = await client.listTools();

      const deleteTool = tools.find((tool) => tool.name === 'delete_file');
      expect(deleteTool).toBeDefined();
      expect(deleteTool?.description ?? '').toContain('ゴミ箱');
    });
  });

  describe('[3] delete_file はゴミ箱へ移動する', () => {
    it('F-001/AC-3 原本ディレクトリからファイルが無くなり、ゴミ箱のディレクトリに同じ内容のファイルが 1 つ在る', async () => {
      const client = await connect(fullDeps());

      const result = await call(client, 'delete_file', { path: 'docs/a.txt' });

      expectSuccess(result);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(hashesUnder(trashDir)).toEqual([sha256(Buffer.from(A_CONTENT))]);
    });

    it('F-001/AC-3 結果の structuredContent は trash.list() の同じ項目と同じ値で、isError は偽', async () => {
      const client = await connect(fullDeps());

      const result = await call(client, 'delete_file', { path: 'docs/a.txt' });

      const structured = expectSuccess(result);
      const listed = await listCopy();
      expect(listed).toHaveLength(1);
      expect(structured).toEqual(listed[0]);
      expect(structured).toMatchObject({
        originalPath: 'docs/a.txt',
        deletedAt: new Date(T0).toISOString(),
        size: Buffer.byteLength(A_CONTENT),
      });
      expect(typeof structured['id']).toBe('string');
    });
  });

  describe('[4] delete_file の操作履歴', () => {
    it('F-001/AC-3 delete_file の後、操作履歴の最新の記録は kind: delete、pathBefore: docs/a.txt、via: mcp', async () => {
      const client = await connect(fullDeps());

      expectSuccess(await call(client, 'delete_file', { path: 'docs/a.txt' }));

      expect(latestRecord()).toMatchObject({ kind: 'delete', pathBefore: 'docs/a.txt', via: 'mcp' });
    });
  });

  describe('[5] delete_file の失敗', () => {
    it.each([
      ['存在しないパス', 'docs/no-such-file.txt', 'not-found'],
      ['ディレクトリ', 'docs/sub', 'not-a-file'],
      ['原本の外を指すパス', '../x', 'outside-root'],
    ])('F-001/AC-3 %s は isError: true で code は期待の値。原本ディレクトリとゴミ箱は変わらない', async (_label, target, code) => {
      // A real file outside the source root, at the place `../x` points to.
      fs.writeFileSync(path.join(tempRoot, 'x'), 'outside the source root\n');
      const client = await connect(fullDeps());
      const before = snapshotAll();

      const result = await call(client, 'delete_file', { path: target });

      expectToolError(result, code);
      expect(snapshotAll()).toEqual(before);
      expect(await trash.list()).toEqual([]);
    });
  });

  describe('[6] move_file(リネーム)', () => {
    it('F-001/AC-13 同じディレクトリの to へ動き、結果は { kind: rename, from, to }。操作履歴に変更前の名前が via: mcp で記録される', async () => {
      const client = await connect(fullDeps());

      const result = await call(client, 'move_file', { from: 'docs/a.txt', to: 'docs/b.txt' });

      expect(expectSuccess(result)).toEqual({ kind: 'rename', from: 'docs/a.txt', to: 'docs/b.txt' });
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(fs.readFileSync(sourceFile('docs/b.txt'), 'utf8')).toBe(A_CONTENT);
      expect(latestRecord()).toMatchObject({
        kind: 'rename',
        pathBefore: 'docs/a.txt',
        pathAfter: 'docs/b.txt',
        via: 'mcp',
      });
    });
  });

  describe('[7] move_file(移動)', () => {
    it('F-001/AC-14 ディレクトリの違う to は kind: move で、操作履歴に pathBefore: docs/a.txt、via: mcp が記録される', async () => {
      const client = await connect(fullDeps());

      const result = await call(client, 'move_file', { from: 'docs/a.txt', to: 'archive/a.txt' });

      expect(expectSuccess(result)).toMatchObject({ kind: 'move', from: 'docs/a.txt', to: 'archive/a.txt' });
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(fs.readFileSync(sourceFile('archive/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(latestRecord()).toMatchObject({ kind: 'move', pathBefore: 'docs/a.txt', via: 'mcp' });
    });
  });

  describe('[8] move_file の失敗', () => {
    it('F-001/AC-13 from が無いと not-found で、原本ディレクトリは変わらず、記録は増えない', async () => {
      const client = await connect(fullDeps());
      const before = snapshotAll();

      const result = await call(client, 'move_file', { from: 'docs/no-such-file.txt', to: 'docs/b.txt' });

      expectToolError(result, 'not-found');
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-13 to に同名が在ると conflict で、error.path は変更後のパス。原本ディレクトリは変わらず、記録は増えない', async () => {
      const client = await connect(fullDeps());
      const before = snapshotAll();

      const result = await call(client, 'move_file', { from: 'docs/a.txt', to: 'docs/other.txt' });

      const error = expectToolError(result, 'conflict');
      expect(error['path']).toBe('docs/other.txt');
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.readFileSync(sourceFile('docs/other.txt'), 'utf8')).toBe(OTHER_CONTENT);
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-14 from が原本の外を指すと outside-root で、何も変わらず、記録は増えない', async () => {
      fs.writeFileSync(path.join(tempRoot, 'x'), 'outside the source root\n');
      const client = await connect(fullDeps());
      const before = snapshotAll();

      const result = await call(client, 'move_file', { from: '../x', to: 'docs/x.txt' });

      expectToolError(result, 'outside-root');
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-14 to が原本の外を指すと outside-root で、何も変わらず、記録は増えない', async () => {
      const client = await connect(fullDeps());
      const before = snapshotAll();

      const result = await call(client, 'move_file', { from: 'docs/a.txt', to: '../x' });

      expectToolError(result, 'outside-root');
      expect(fs.existsSync(path.join(tempRoot, 'x'))).toBe(false);
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });
  });

  describe('[9] restore_file', () => {
    it('F-001/AC-33 delete_file の結果の id を渡すと、元のパスに元の内容のファイルが戻り、結果は削除のときと同じ項目', async () => {
      const client = await connect(fullDeps());
      const before = snapshot(sourceDir);
      const deleted = expectSuccess(await call(client, 'delete_file', { path: 'docs/a.txt' }));
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      nowMs = T0 + HOUR;

      const result = await call(client, 'restore_file', { id: deleted['id'] });

      expect(expectSuccess(result)).toEqual(deleted);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(snapshot(sourceDir)).toEqual(before);
    });

    it('F-001/AC-33 restore_file の後、操作履歴の最新の記録は kind: restore、via: mcp', async () => {
      const client = await connect(fullDeps());
      const deleted = expectSuccess(await call(client, 'delete_file', { path: 'docs/a.txt' }));

      expectSuccess(await call(client, 'restore_file', { id: deleted['id'] }));

      expect(latestRecord()).toMatchObject({ kind: 'restore', via: 'mcp' });
    });
  });

  describe('[10] 復元先に同名のファイルが在る', () => {
    it('F-001/AC-34 restore_file は isError: true で code は conflict、error.path は復元先のパス。上書きされず、項目はゴミ箱に残る', async () => {
      const client = await connect(fullDeps());
      const deleted = expectSuccess(await call(client, 'delete_file', { path: 'docs/a.txt' }));
      const occupant = 'another file placed at docs/a.txt after the deletion\n';
      fs.writeFileSync(sourceFile('docs/a.txt'), occupant);
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const result = await call(client, 'restore_file', { id: deleted['id'] });

      const error = expectToolError(result, 'conflict');
      expect(error['path']).toBe('docs/a.txt');
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(occupant);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect((await trash.list()).map((item) => item.id)).toEqual([deleted['id']]);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(hashesUnder(trashDir)).toEqual([sha256(Buffer.from(A_CONTENT))]);
    });
  });

  describe('[11] ゴミ箱に無い id', () => {
    it('F-001/AC-35 でたらめな文字列の restore_file は isError: true で code は not-found。原本ディレクトリもゴミ箱も変わらない', async () => {
      const client = await connect(fullDeps());
      expectSuccess(await call(client, 'delete_file', { path: 'docs/a.txt' }));
      const before = snapshotAll();
      const listBefore = await listCopy();

      const result = await call(client, 'restore_file', { id: 'no-such-item-zzq' });

      expectToolError(result, 'not-found');
      expect(snapshotAll()).toEqual(before);
      expect(await trash.list()).toEqual(listBefore);
    });

    it('F-001/AC-35 既に復元した id の restore_file は isError: true で code は not-found。原本ディレクトリもゴミ箱も変わらない', async () => {
      const client = await connect(fullDeps());
      const restored = expectSuccess(await call(client, 'delete_file', { path: 'docs/a.txt' }));
      expectSuccess(await call(client, 'delete_file', { path: 'docs/other.txt' }));
      expectSuccess(await call(client, 'restore_file', { id: restored['id'] }));
      const before = snapshotAll();
      const listBefore = await listCopy();
      expect(listBefore).toHaveLength(1);

      const result = await call(client, 'restore_file', { id: restored['id'] });

      expectToolError(result, 'not-found');
      expect(snapshotAll()).toEqual(before);
      expect(await trash.list()).toEqual(listBefore);
    });
  });

  describe('[12] list_trash(保持期間 30 日)', () => {
    it('F-001/AC-36 各項目の id・originalPath・deletedAt・size・remainingDays を、削除の古い順に返す。retention は days、retentionDays は 30', async () => {
      const client = await connect(fullDeps(DAYS_30));
      const first = expectSuccess(await call(client, 'delete_file', { path: 'docs/other.txt' }));
      nowMs = T0 + HOUR;
      const second = expectSuccess(await call(client, 'delete_file', { path: 'readme.txt' }));
      nowMs = T0 + 2 * HOUR;
      const third = expectSuccess(await call(client, 'delete_file', { path: 'docs/a.txt' }));

      const body = expectSuccess(await call(client, 'list_trash', {}));

      expect(body['retention']).toBe('days');
      expect(body['retentionDays']).toBe(30);
      expect(Array.isArray(body['items'])).toBe(true);
      const items = body['items'] as Json[];
      expect(items.map((item) => item['id'])).toEqual([first['id'], second['id'], third['id']]);
      expect(items.map((item) => item['originalPath'])).toEqual(['docs/other.txt', 'readme.txt', 'docs/a.txt']);
      expect(items.map((item) => item['deletedAt'])).toEqual([
        new Date(T0).toISOString(),
        new Date(T0 + HOUR).toISOString(),
        new Date(T0 + 2 * HOUR).toISOString(),
      ]);
      const listed = await listCopy();
      for (const item of items) {
        const same = listed.find((candidate) => candidate['id'] === item['id']);
        expect(same).toBeDefined();
        expect(item).toMatchObject(same as Json);
        expect(Object.keys(item)).toContain('remainingDays');
        expect(typeof item['remainingDays']).toBe('number');
      }
    });

    it.each([
      ['削除の直後', 0, 30],
      ['ちょうど 24 時間後', DAY, 29],
      ['期限を過ぎた後(31 日後)', 31 * DAY, 0],
    ])('F-001/AC-36 保持期間 30 日で、%s の remainingDays は期待の値', async (_label, elapsedMs, expected) => {
      const client = await connect(fullDeps(DAYS_30));
      expectSuccess(await call(client, 'delete_file', { path: 'docs/a.txt' }));
      nowMs = T0 + elapsedMs;

      const body = expectSuccess(await call(client, 'list_trash', {}));

      expect(body['retention']).toBe('days');
      expect(body['retentionDays']).toBe(30);
      expect((body['items'] as Json[]).map((item) => item['remainingDays'])).toEqual([expected]);
    });
  });

  describe('[13] list_trash(無期限・空)', () => {
    it('F-001/AC-36 保持期間が無期限のとき、retention は unlimited、retentionDays と各項目の remainingDays は null', async () => {
      const client = await connect(fullDeps(UNLIMITED));
      expectSuccess(await call(client, 'delete_file', { path: 'readme.txt' }));
      nowMs = T0 + 3 * DAY;
      expectSuccess(await call(client, 'delete_file', { path: 'docs/a.txt' }));

      const body = expectSuccess(await call(client, 'list_trash', {}));

      expect(body['retention']).toBe('unlimited');
      expect(body['retentionDays']).toBeNull();
      const items = body['items'] as Json[];
      expect(items).toHaveLength(2);
      for (const item of items) {
        expect(Object.keys(item)).toContain('remainingDays');
        expect(item['remainingDays']).toBeNull();
      }
    });

    it.each([
      ['保持期間 30 日', DAYS_30],
      ['無期限', UNLIMITED],
    ])('F-001/AC-36 %s で、ゴミ箱が空のとき items は空の配列', async (_label, retention) => {
      const client = await connect(fullDeps(retention));

      const body = expectSuccess(await call(client, 'list_trash', {}));

      expect(body['items']).toEqual([]);
    });
  });

  describe('[14] list_trash は読み取りだけ', () => {
    it('F-001/AC-36 呼んでも、原本ディレクトリ・ゴミ箱・trash.list() は変わらない', async () => {
      const client = await connect(fullDeps(DAYS_30));
      expectSuccess(await call(client, 'delete_file', { path: 'readme.txt' }));
      nowMs = T0 + DAY;
      expectSuccess(await call(client, 'delete_file', { path: 'docs/a.txt' }));
      const before = snapshotAll();
      const listBefore = await listCopy();

      const first = expectSuccess(await call(client, 'list_trash', {}));
      const second = expectSuccess(await call(client, 'list_trash', {}));

      expect(second).toEqual(first);
      expect(snapshotAll()).toEqual(before);
      expect(await trash.list()).toEqual(listBefore);
    });

    it('F-001/AC-36 期限を過ぎた項目も、list_trash では消えない', async () => {
      const client = await connect(fullDeps(DAYS_30));
      const deleted = expectSuccess(await call(client, 'delete_file', { path: 'docs/a.txt' }));
      nowMs = T0 + 100 * DAY;
      const before = snapshotAll();
      const listBefore = await listCopy();
      expect(listBefore.map((item) => item['id'])).toEqual([deleted['id']]);

      const first = expectSuccess(await call(client, 'list_trash', {}));
      const second = expectSuccess(await call(client, 'list_trash', {}));

      expect((first['items'] as Json[]).map((item) => item['id'])).toEqual([deleted['id']]);
      expect((second['items'] as Json[]).map((item) => item['id'])).toEqual([deleted['id']]);
      expect(snapshotAll()).toEqual(before);
      expect(await trash.list()).toEqual(listBefore);
    });
  });

  describe('[15] content[0] は structuredContent と同じ内容の JSON', () => {
    it('Task-10 成功の結果(delete_file・move_file・list_trash・restore_file)で、content[0] は type: text で、text の JSON は structuredContent と同じ値', async () => {
      const client = await connect(fullDeps());

      const moved = await call(client, 'move_file', { from: 'docs/other.txt', to: 'archive/other.txt' });
      const deleted = await call(client, 'delete_file', { path: 'docs/a.txt' });
      const listed = await call(client, 'list_trash', {});
      const restored = await call(client, 'restore_file', { id: expectSuccess(deleted)['id'] });

      for (const result of [moved, deleted, listed, restored]) {
        expectSuccess(result);
        expectTextMirrorsStructured(result);
      }
    });

    it('Task-10 失敗の結果(not-found・conflict・unavailable)でも、content[0] は type: text で、text の JSON は structuredContent と同じ値', async () => {
      const client = await connect(fullDeps());
      const bare = await connect({});

      const notFound = await call(client, 'delete_file', { path: 'docs/no-such-file.txt' });
      const conflict = await call(client, 'move_file', { from: 'docs/a.txt', to: 'docs/other.txt' });
      const missingId = await call(client, 'restore_file', { id: 'no-such-item-zzq' });
      const unavailable = await call(bare, 'list_trash', {});

      expectToolError(notFound, 'not-found');
      expectToolError(conflict, 'conflict');
      expectToolError(missingId, 'not-found');
      expectToolError(unavailable, 'unavailable');
      for (const result of [notFound, conflict, missingId, unavailable]) {
        expectTextMirrorsStructured(result);
      }
    });
  });

  describe('[16] deps が足りない', () => {
    it('Task-10 trash を渡さないとき、delete_file・restore_file・list_trash は isError: true で code は unavailable。何も変わらない', async () => {
      const client = await connect({ mover, retention: DAYS_30, clock });
      const before = snapshotAll();

      expectToolError(await call(client, 'delete_file', { path: 'docs/a.txt' }), 'unavailable');
      expectToolError(await call(client, 'restore_file', { id: 'no-such-item-zzq' }), 'unavailable');
      expectToolError(await call(client, 'list_trash', {}), 'unavailable');

      expect(snapshotAll()).toEqual(before);
    });

    it('Task-10 deps が空(createMcpServer({}))のとき、4 つのツールはどれも unavailable', async () => {
      const client = await connect({});
      const before = snapshotAll();

      expectToolError(await call(client, 'delete_file', { path: 'docs/a.txt' }), 'unavailable');
      expectToolError(await call(client, 'restore_file', { id: 'no-such-item-zzq' }), 'unavailable');
      expectToolError(await call(client, 'list_trash', {}), 'unavailable');
      expectToolError(await call(client, 'move_file', { from: 'docs/a.txt', to: 'docs/b.txt' }), 'unavailable');

      expect(snapshotAll()).toEqual(before);
    });

    it('Task-10 mover を渡さないとき、move_file は unavailable で、ファイルは動かない', async () => {
      const client = await connect({ trash, retention: DAYS_30, clock });
      const before = snapshotAll();

      expectToolError(await call(client, 'move_file', { from: 'docs/a.txt', to: 'docs/b.txt' }), 'unavailable');

      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('Task-10 retention を渡さないとき、list_trash は unavailable', async () => {
      const client = await connect({ trash, mover, clock });

      expectToolError(await call(client, 'list_trash', {}), 'unavailable');
    });

    it.each<[string, () => McpDeps]>([
      ['deps が空', () => ({})],
      ['trash が無い', () => ({ mover, retention: DAYS_30, clock })],
      ['mover が無い', () => ({ trash, retention: DAYS_30, clock })],
      ['retention が無い', () => ({ trash, mover, clock })],
    ])('Task-10 %sときも、ツールの一覧は変わらず 4 つ', async (_label, makeDeps) => {
      const client = await connect(makeDeps());

      const { tools } = await client.listTools();

      expect(tools.map((tool) => tool.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    });
  });

  describe('[17] 入力が定義に合わない', () => {
    it.each<[string, Json]>([
      ['path が無い', {}],
      ['path が数値', { path: 1 }],
    ])('Task-10 delete_file で %sとき、ファイルは動かない(isError: true、または callTool が例外を投げる)', async (_label, args) => {
      const client = await connect(fullDeps());
      const before = snapshotAll();

      let result: ToolResult | undefined;
      try {
        result = await call(client, 'delete_file', args);
      } catch {
        result = undefined;
      }

      if (result !== undefined) {
        expect(result.isError).toBe(true);
      }
      expect(snapshotAll()).toEqual(before);
      expect(await trash.list()).toEqual([]);
      expect(history.list()).toHaveLength(0);
    });
  });
});
