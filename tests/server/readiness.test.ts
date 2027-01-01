import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtractionResult } from '../../src/extract/index.js';
import type { IngestionParts } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

type Json = Record<string, unknown>;
type Kind = 'http' | 'mcp-stdio';

/** Modification time of files that were finished long before the scan */
const OLD = new Date('2026-01-02T03:04:05.000Z');
/** Upper limit of every wait. Longer than START_LIMIT_MS, so that a late start is reported as late */
const WAIT = { timeout: 8000, interval: 10 };
/** The promise: the reading starts within this time after the response */
const START_LIMIT_MS = 5000;
/** No second scan happens while a test runs */
const LONG_SCAN_MS = 3_600_000;
const SHORT_SCAN_MS = 20;
const LEASE_INTERVAL_MS = 20;
/** A scan leaves files alone that were modified less than 2 seconds before */
const SETTLED_AGE_MS = 2500;
const NOTHING_WAITS = { preparing: false, pending: 0, failed: 0 };

interface SearchBody {
  readonly pending: number;
  readonly unprocessed: readonly { readonly path: string; readonly reason: string }[];
  readonly hits: readonly { readonly files: readonly { readonly path: string }[] }[];
}

interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Fakes of the parts that would start processes or use the network. A content that starts with 'hold' waits for `held`. */
class FakeParts {
  readonly held: Gate = gate();
  /** When it is set, every document waits, so that reading one again cannot go unnoticed */
  holdAll = false;
  /** The warm-up picture is not in it */
  readonly extracted: { readonly text: string; readonly at: number }[] = [];

  texts(): string[] {
    return this.extracted.map((item) => item.text).sort();
  }

  readonly parts: IngestionParts = {
    openExtractor: () => ({
      versions: { extractor: 'fake 1' },
      extract: async ({ name, content }): Promise<ExtractionResult> => {
        if (name.endsWith('.png')) return { status: 'ok', segments: [{ text: 'ocr', position: null }], usedOcr: true, durationMs: 1 };
        const text = Buffer.from(content).toString('utf8');
        this.extracted.push({ text, at: Date.now() });
        if (this.holdAll || text.startsWith('hold')) await this.held.opened;
        return { status: 'ok', segments: [{ text, position: { kind: 'order', index: 1 } }], usedOcr: false, durationMs: 1 };
      },
      close: async () => undefined,
    }),
    ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
    openTokenizer: async () => ({ versions: { tokenizer: 'words 1' }, tokens: (text) => text.split(/\s+/).filter((word) => word !== '') }),
  };
}

interface Filetto {
  readonly running: Running;
  readonly fake: FakeParts;
  readonly stdin: PassThrough;
  stdout(): string;
}

// ---------------------------------------------------------------- requests

async function send(filetto: Filetto, method: string, target: string, body?: unknown): Promise<Response> {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  return await filetto.running.handle(new Request(`http://localhost${target}`, body === undefined ? { method } : { method, headers, body: JSON.stringify(body) }));
}

async function json<T = Json>(response: Response, status = 200): Promise<T> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return JSON.parse(text) as T;
}

const pathQuery = (target: string): string => new URLSearchParams({ path: target }).toString();

async function upload(filetto: Filetto, target: string, content: string): Promise<void> {
  const request = new Request(`http://localhost/api/files/content?${pathQuery(target)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: content });
  await json(await filetto.running.handle(request), 201);
}
const copy = async (filetto: Filetto, from: string, to: string): Promise<void> => void (await json(await send(filetto, 'POST', '/api/files/copy', { from, to }), 201));
const move = async (filetto: Filetto, from: string, to: string): Promise<void> => void (await json(await send(filetto, 'POST', '/api/files/move', { from, to })));
const moveFolder = async (filetto: Filetto, from: string, to: string): Promise<void> => void (await json(await send(filetto, 'POST', '/api/folders/move', { from, to })));
const remove = async (filetto: Filetto, target: string): Promise<string> => (await json<{ id: string }>(await send(filetto, 'DELETE', `/api/files?${pathQuery(target)}`))).id;
const removeFolder = async (filetto: Filetto, target: string): Promise<string> => (await json<{ id: string }>(await send(filetto, 'DELETE', `/api/folders?${pathQuery(target)}`))).id;
const restore = async (filetto: Filetto, id: string): Promise<void> => void (await json(await send(filetto, 'POST', `/api/trash/${encodeURIComponent(id)}/restore`)));

async function callTool(filetto: Filetto, name: string, args: Json): Promise<void> {
  const message = await json<{ result?: { isError?: boolean } }>(await send(filetto, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
  expect(message.result, JSON.stringify(message)).toBeDefined();
  expect(message.result?.isError ?? false, JSON.stringify(message)).toBe(false);
}

async function requestOverStdio(filetto: Filetto, id: number, method: string, params: Json): Promise<Json> {
  filetto.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return await vi.waitFor(() => {
    const written = filetto.stdout();
    // A line may still be incomplete
    expect(written).toMatch(/\n$/);
    const messages = written.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Json);
    const response = messages.find((message) => message['id'] === id);
    if (response === undefined) throw new Error(`no response to the request ${id} yet`);
    return response;
  }, WAIT);
}

const readiness = async (filetto: Filetto): Promise<Json> => await json(await send(filetto, 'GET', '/api/readiness'));
const search = async (filetto: Filetto, q: string): Promise<SearchBody> => await json<SearchBody>(await send(filetto, 'GET', `/api/search?${new URLSearchParams({ q, limit: '100' }).toString()}`));
const pathsIn = (body: SearchBody): string[] => body.hits.flatMap((hit) => hit.files.map((file) => file.path)).sort();

/** The files wait, in every answer that counts them. */
async function expectWaiting(filetto: Filetto, paths: readonly string[]): Promise<void> {
  expect(await readiness(filetto)).toEqual({ preparing: false, pending: paths.length, failed: 0 });
  const body = await search(filetto, 'hold');
  expect(body.pending).toBe(paths.length);
  expect(body.unprocessed).toEqual([...paths].sort().map((target) => ({ path: target, reason: 'pending' })));
}

async function untilReady(filetto: Filetto): Promise<void> {
  await vi.waitFor(async () => expect(await readiness(filetto)).toEqual(NOTHING_WAITS), WAIT);
}

/** Returns when the reading started. */
async function untilExtracting(fake: FakeParts, texts: readonly string[]): Promise<number> {
  return await vi.waitFor(() => {
    const first = fake.extracted.find((item) => texts.includes(item.text));
    if (first === undefined) throw new Error(`none of these was read yet: ${texts.join(', ')}`);
    return first.at;
  }, WAIT);
}

describe('操作で置いたファイルを、走査を待たずに準備中にする', () => {
  let tempRoot: string;
  let sourceDir: string;
  let derivedPath: string;
  let filettos: Filetto[];

  function put(relativePath: string, content: string): void {
    const target = path.join(sourceDir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.utimesSync(target, OLD, OLD);
  }

  async function boot(kind: Kind = 'http', scanIntervalMs = LONG_SCAN_MS): Promise<Filetto> {
    const fake = new FakeParts();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let written = '';
    stdout.on('data', (chunk: Buffer) => (written += chunk.toString('utf8')));
    const stderr: string[] = [];
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: sourceDir,
        FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
        FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
        FILETTO_DERIVED_PATH: derivedPath,
      },
      stderr: { write: (text: string) => stderr.push(text) },
      listen: false,
      ingestion: { parts: fake.parts, scanIntervalMs, leaseIntervalMs: LEASE_INTERVAL_MS },
      ...(kind === 'mcp-stdio' ? { argv: ['--mcp-stdio'], stdio: { stdin, stdout } } : {}),
    });
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
    const filetto: Filetto = { running: result.running, fake, stdin, stdout: () => written };
    filettos.push(filetto);
    expect(result.running.degraded, stderr.join('')).toEqual([]);
    return filetto;
  }

  /** Starts, and waits for the end of the first scan. The next one is an hour away unless the interval is given. */
  async function bootSettled(kind: Kind = 'http', scanIntervalMs = LONG_SCAN_MS): Promise<Filetto> {
    const filetto = await boot(kind, scanIntervalMs);
    await filetto.running.ingestion?.settled();
    return filetto;
  }

  async function bootPair(kinds: readonly [Kind, Kind]): Promise<{ leader: Filetto; follower: Filetto }> {
    const leader = await bootSettled(kinds[0]);
    const follower = await bootSettled(kinds[1]);
    expect([leader, follower].map((filetto) => filetto.running.ingestion?.role())).toEqual(['leader', 'follower']);
    return { leader, follower };
  }

  function runOnDerived(sql: string): void {
    const ledger = openLedger({ path: path.join(derivedPath, 'derived.db') });
    try {
      ledger.run(sql);
    } finally {
      ledger.close();
    }
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-readiness-')));
    sourceDir = path.join(tempRoot, 'source');
    derivedPath = path.join(tempRoot, 'derived');
    fs.mkdirSync(sourceDir);
    filettos = [];
  });

  afterEach(async () => {
    for (const { fake } of filettos) fake.held.open();
    for (const { running } of filettos) await running.close().catch(() => undefined);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('応答の時点から準備中で、5 秒以内に読み取りを始める', () => {
    interface Case {
      readonly label: string;
      /** Files that another application put after the scan: Filetto does not know them before the operation */
      readonly unknown?: Readonly<Record<string, string>>;
      /** What comes before the operation. Returns the id in the trash */
      readonly before?: (filetto: Filetto) => Promise<string>;
      readonly operate: (filetto: Filetto, id: string) => Promise<void>;
      /** path → content */
      readonly placed: Readonly<Record<string, string>>;
    }

    const FOLDER = { 'd/a.txt': 'hold alpha', 'd/sub/b.txt': 'hold beta' };
    const MOVED_FOLDER = { 'e/a.txt': 'hold alpha', 'e/sub/b.txt': 'hold beta' };
    const cases: readonly Case[] = [
      { label: 'アップロード', operate: (filetto) => upload(filetto, 'new/a.txt', 'hold alpha'), placed: { 'new/a.txt': 'hold alpha' } },
      { label: 'ファイルのコピー', unknown: { 'a.txt': 'hold alpha' }, operate: (filetto) => copy(filetto, 'a.txt', 'b.txt'), placed: { 'b.txt': 'hold alpha' } },
      { label: 'フォルダーのコピー', unknown: FOLDER, operate: (filetto) => copy(filetto, 'd', 'e'), placed: MOVED_FOLDER },
      { label: 'ファイルの移動', unknown: { 'a.txt': 'hold alpha' }, operate: (filetto) => move(filetto, 'a.txt', 'f/b.txt'), placed: { 'f/b.txt': 'hold alpha' } },
      { label: 'フォルダーの移動', unknown: FOLDER, operate: (filetto) => moveFolder(filetto, 'd', 'e'), placed: MOVED_FOLDER },
      { label: 'ファイルの復元', unknown: { 'a.txt': 'hold alpha' }, before: (filetto) => remove(filetto, 'a.txt'), operate: restore, placed: { 'a.txt': 'hold alpha' } },
      { label: 'フォルダーの復元', unknown: FOLDER, before: (filetto) => removeFolder(filetto, 'd'), operate: restore, placed: FOLDER },
      {
        label: 'MCP の move_file',
        unknown: { 'a.txt': 'hold alpha' },
        operate: (filetto) => callTool(filetto, 'move_file', { from: 'a.txt', to: 'f/b.txt' }),
        placed: { 'f/b.txt': 'hold alpha' },
      },
      {
        label: 'MCP の restore_file',
        unknown: { 'a.txt': 'hold alpha' },
        before: (filetto) => remove(filetto, 'a.txt'),
        operate: (filetto, id) => callTool(filetto, 'restore_file', { id }),
        placed: { 'a.txt': 'hold alpha' },
      },
    ];

    it.each(cases)('F-007/AC-1 F-007/AC-2 $label', async ({ unknown = {}, before, operate, placed }) => {
      const filetto = await bootSettled();
      for (const [target, content] of Object.entries(unknown)) put(target, content);
      const id = (await before?.(filetto)) ?? '';
      expect(await readiness(filetto)).toEqual(NOTHING_WAITS);

      await operate(filetto, id);
      const answeredAt = Date.now();

      const paths = Object.keys(placed);
      const contents = Object.values(placed);
      await expectWaiting(filetto, paths);
      expect((await untilExtracting(filetto.fake, contents)) - answeredAt).toBeLessThanOrEqual(START_LIMIT_MS);

      filetto.fake.held.open();
      await untilReady(filetto);
      expect(pathsIn(await search(filetto, 'hold'))).toEqual([...paths].sort());
      expect(filetto.fake.texts()).toEqual([...contents].sort());
    });
  });

  describe('読み取り済みの内容と同じなら、待たずに検索できる', () => {
    interface Case {
      readonly label: string;
      readonly operate: (filetto: Filetto) => Promise<void>;
      /** The paths that have the content after it */
      readonly found: readonly string[];
    }

    const cases: readonly Case[] = [
      { label: 'アップロード', operate: (filetto) => upload(filetto, 'n.txt', 'apple'), found: ['a.txt', 'd/b.txt', 'n.txt'] },
      { label: 'ファイルのコピー', operate: (filetto) => copy(filetto, 'a.txt', 'n.txt'), found: ['a.txt', 'd/b.txt', 'n.txt'] },
      { label: 'フォルダーのコピー', operate: (filetto) => copy(filetto, 'd', 'e'), found: ['a.txt', 'd/b.txt', 'e/b.txt'] },
      { label: 'ファイルの移動', operate: (filetto) => move(filetto, 'a.txt', 'n.txt'), found: ['d/b.txt', 'n.txt'] },
      { label: 'フォルダーの移動', operate: (filetto) => moveFolder(filetto, 'd', 'e'), found: ['a.txt', 'e/b.txt'] },
      { label: 'ファイルの復元', operate: async (filetto) => restore(filetto, await remove(filetto, 'a.txt')), found: ['a.txt', 'd/b.txt'] },
      { label: 'フォルダーの復元', operate: async (filetto) => restore(filetto, await removeFolder(filetto, 'd')), found: ['a.txt', 'd/b.txt'] },
      { label: 'MCP の move_file', operate: (filetto) => callTool(filetto, 'move_file', { from: 'a.txt', to: 'n.txt' }), found: ['d/b.txt', 'n.txt'] },
      { label: 'MCP の restore_file', operate: async (filetto) => callTool(filetto, 'restore_file', { id: await remove(filetto, 'a.txt') }), found: ['a.txt', 'd/b.txt'] },
    ];

    it.each(cases)('F-007/AC-1 $label', async ({ operate, found }) => {
      put('a.txt', 'apple');
      put('d/b.txt', 'apple');
      const filetto = await bootSettled();
      expect(filetto.fake.texts()).toEqual(['apple']);
      filetto.fake.holdAll = true;

      await operate(filetto);

      expect(await readiness(filetto)).toEqual(NOTHING_WAITS);
      expect(pathsIn(await search(filetto, 'apple'))).toEqual(found);
      expect(filetto.fake.texts()).toEqual(['apple']);
    });
  });

  describe('取り込みの担当でないプロセスで置いたとき', () => {
    it.each([
      ['http', 'http'],
      ['mcp-stdio', 'http'],
    ] as const)('F-007/AC-1 F-007/AC-2 follower(担当は %s)へのアップロードは、両方で準備中になり、担当が走査を待たずに読む', async (...kinds) => {
      const { leader, follower } = await bootPair(kinds);

      await upload(follower, 'a.txt', 'hold alpha');
      const answeredAt = Date.now();

      for (const filetto of [follower, leader]) await expectWaiting(filetto, ['a.txt']);
      expect((await untilExtracting(leader.fake, ['hold alpha'])) - answeredAt).toBeLessThanOrEqual(START_LIMIT_MS);

      leader.fake.held.open();
      for (const filetto of [follower, leader]) {
        await untilReady(filetto);
        expect(pathsIn(await search(filetto, 'alpha'))).toEqual(['a.txt']);
      }
      expect(leader.fake.texts()).toEqual(['hold alpha']);
      expect(follower.fake.texts()).toEqual([]);
    });

    it('F-007/AC-1 F-007/AC-2 標準入出力の move_file で置いたものも、担当が走査を待たずに読む', async () => {
      const { leader, follower } = await bootPair(['http', 'mcp-stdio']);
      put('a.txt', 'hold alpha');
      await requestOverStdio(follower, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
      follower.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      const { result } = (await requestOverStdio(follower, 2, 'tools/call', { name: 'move_file', arguments: { from: 'a.txt', to: 'b.txt' } })) as { result?: { isError?: boolean } };
      const answeredAt = Date.now();
      expect(result).toBeDefined();
      expect(result?.isError ?? false).toBe(false);

      for (const filetto of [follower, leader]) await expectWaiting(filetto, ['b.txt']);
      expect((await untilExtracting(leader.fake, ['hold alpha'])) - answeredAt).toBeLessThanOrEqual(START_LIMIT_MS);
      expect(follower.fake.texts()).toEqual([]);
    });

    it('F-007/AC-1 読み取り済みの内容なら、follower への応答の直後から、両方で検索できる', async () => {
      put('a.txt', 'apple');
      const { leader, follower } = await bootPair(['http', 'http']);
      leader.fake.holdAll = true;

      await upload(follower, 'b.txt', 'apple');

      for (const filetto of [follower, leader]) {
        expect(await readiness(filetto)).toEqual(NOTHING_WAITS);
        expect(pathsIn(await search(filetto, 'apple'))).toEqual(['a.txt', 'b.txt']);
      }
      expect([...leader.fake.texts(), ...follower.fake.texts()]).toEqual(['apple']);
    });
  });

  describe('走査との関係', () => {
    it.each([
      ['読み終えた後', 'alpha'],
      ['読んでいる途中', 'hold alpha'],
    ])('F-007/AC-1 後の走査は、置いたファイルを 2 回読まない(%sの走査)', async (_label, content) => {
      const filetto = await bootSettled('http', SHORT_SCAN_MS);
      await upload(filetto, 'a.txt', content);
      await copy(filetto, 'a.txt', 'b.txt');
      await move(filetto, 'b.txt', 'c.txt');
      await untilExtracting(filetto.fake, [content]);
      const placedAt = Date.now();

      // From here on a scan does not put the files off any more, and z.txt shows that one has run
      await vi.waitFor(() => expect(Date.now() - placedAt).toBeGreaterThan(SETTLED_AGE_MS), WAIT);
      put('z.txt', 'zebra');
      await vi.waitFor(async () => {
        const body = await search(filetto, 'zebra');
        expect([...pathsIn(body), ...body.unprocessed.map((file) => file.path)]).toContain('z.txt');
      }, WAIT);

      filetto.fake.held.open();
      await untilReady(filetto);
      expect(pathsIn(await search(filetto, 'alpha'))).toEqual(['a.txt', 'c.txt']);
      expect(filetto.fake.texts()).toEqual([content, 'zebra'].sort());
    });

    it('F-007/AC-1 一覧へ入れられなくても、操作の応答は成功のままで、次の走査が拾う', async () => {
      put('copied.txt', 'apple one');
      put('moved.txt', 'apple two');
      put('deleted.txt', 'apple three');
      const filetto = await bootSettled('http', SHORT_SCAN_MS);
      const id = await remove(filetto, 'deleted.txt');

      runOnDerived("CREATE TRIGGER refuse_files BEFORE INSERT ON source_files BEGIN SELECT RAISE(ABORT, 'refused by the test'); END");
      try {
        await upload(filetto, 'uploaded.txt', 'apple four');
        await copy(filetto, 'copied.txt', 'copied-2.txt');
        await move(filetto, 'moved.txt', 'moved-2.txt');
        await restore(filetto, id);
      } finally {
        runOnDerived('DROP TRIGGER refuse_files');
      }

      await vi.waitFor(async () => expect(pathsIn(await search(filetto, 'apple'))).toEqual(['copied-2.txt', 'copied.txt', 'deleted.txt', 'moved-2.txt', 'uploaded.txt']), WAIT);
      expect(await readiness(filetto)).toEqual(NOTHING_WAITS);
    });
  });
});
