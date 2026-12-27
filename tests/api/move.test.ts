import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import { openFileMover } from '../../src/files/index.js';
import type { FileMover } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';
import { openTrash } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

const LOCAL_HOST = '127.0.0.1:8787';
const OPENAPI = '/api/openapi.json';
const MOVE_PATH = '/api/files/move';
const HISTORY_PATH = '/api/history';
const CLOCK_VALUE = '2026-01-02T03:04:05.678Z';
const A_CONTENT = 'content of docs/a.txt\n';
const OTHER_CONTENT = 'content of docs/other.txt\n';

type Json = Record<string, unknown>;

interface RequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly host?: string;
  readonly body?: string;
}

interface ErrorBody {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly path?: unknown;
}

async function send(app: Hono, target: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  headers['host'] = options.host ?? LOCAL_HOST;
  const init: RequestInit = { method: options.method ?? 'GET', headers };
  if (options.body !== undefined) init.body = options.body;
  return await app.request(target, init);
}

/** POST /api/files/move with `body` as the raw request body (content-type: application/json). */
async function sendMoveRaw(app: Hono, body: string | undefined, options: RequestOptions = {}): Promise<Response> {
  const headers = { 'content-type': 'application/json', ...(options.headers ?? {}) };
  return await send(app, MOVE_PATH, {
    ...options,
    method: 'POST',
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

async function sendMove(app: Hono, from: string, to: string, options: RequestOptions = {}): Promise<Response> {
  return await sendMoveRaw(app, JSON.stringify({ from, to }), options);
}

function filesUrl(relativePath: string): string {
  return `/api/files?path=${encodeURIComponent(relativePath)}`;
}

/** The response must be an error of the promised shape; returns the `error` object. */
async function expectError(response: Response, status: number, code: string): Promise<ErrorBody> {
  expect(response.status).toBe(status);
  const body = JSON.parse(await response.text()) as { error?: ErrorBody };
  expect(typeof body.error).toBe('object');
  expect(body.error).not.toBeNull();
  expect(body.error?.code).toBe(code);
  expect(typeof body.error?.message).toBe('string');
  return body.error as ErrorBody;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Follows `$ref` (only `#/...` pointers inside the document) until a plain object is reached. */
function deref(document: Json, value: unknown): Json {
  let current: unknown = value;
  for (let depth = 0; depth < 20; depth += 1) {
    expect(isObject(current)).toBe(true);
    const ref = (current as Json)['$ref'];
    if (typeof ref !== 'string') {
      return current as Json;
    }
    expect(ref.startsWith('#/')).toBe(true);
    let target: unknown = document;
    for (const segment of ref.slice(2).split('/')) {
      expect(isObject(target)).toBe(true);
      target = (target as Json)[segment.replace(/~1/g, '/').replace(/~0/g, '~')];
    }
    current = target;
  }
  throw new Error('the $ref chain is too deep');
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
        lines.push(`file ${relative} ${createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')}`);
      }
    }
  }
  walk(root, '');
  return lines.sort();
}

describe('リネーム・移動と操作履歴の REST API(POST /api/files/move、GET /api/history)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledger: Ledger;
  let source: SourceRoot;
  let history: History;
  let mover: FileMover;
  let trash: Trash;
  let app: Hono;

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  /** Everything below the temporary root except the ledger's own files. */
  function snapshotAll(): string[] {
    return snapshot(tempRoot).filter((line) => !line.includes(' ledger/'));
  }

  async function historyItems(target: string = HISTORY_PATH): Promise<Json[]> {
    const response = await send(app, target);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(isObject(body)).toBe(true);
    const items = (body as Json)['items'];
    expect(Array.isArray(items)).toBe(true);
    return items as Json[];
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-move-api-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    fs.mkdirSync(path.join(sourceDir, 'docs', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'archive'));
    fs.mkdirSync(trashDir);
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'other.txt'), OTHER_CONTENT);

    const clock = (): Date => new Date(CLOCK_VALUE);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    source = await openSourceRoot(sourceDir);
    history = openHistory({ ledger, clock });
    mover = openFileMover({ source, history });
    trash = await openTrash({ source, trashPath: trashDir, ledger, clock, history });
    app = createApp({ source, mover, history, trash });
  });

  afterEach(() => {
    try {
      ledger.close();
    } catch {
      // cleanup only
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[21] リネーム', () => {
    it('F-001/AC-13 POST /api/files/move は 200 で、本文は {"kind":"rename","from":"docs/a.txt","to":"docs/b.txt"}', async () => {
      const response = await sendMove(app, 'docs/a.txt', 'docs/b.txt');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ kind: 'rename', from: 'docs/a.txt', to: 'docs/b.txt' });
    });

    it('F-001/AC-13 ファイルが動き、操作履歴に変更前の名前が via: rest で記録される', async () => {
      const response = await sendMove(app, 'docs/a.txt', 'docs/b.txt');

      expect(response.status).toBe(200);
      expect(fs.readFileSync(sourceFile('docs/b.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      const records = history.list();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        at: CLOCK_VALUE,
        kind: 'rename',
        pathBefore: 'docs/a.txt',
        pathAfter: 'docs/b.txt',
        via: 'rest',
      });
    });
  });

  describe('[22] 移動', () => {
    it('F-001/AC-14 ディレクトリの違う to は 200 で "kind":"move"。変更前のパスが操作履歴に記録される', async () => {
      const response = await sendMove(app, 'docs/a.txt', 'archive/a.txt');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ kind: 'move', from: 'docs/a.txt', to: 'archive/a.txt' });
      expect(fs.readFileSync(sourceFile('archive/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(history.list()[0]).toMatchObject({
        kind: 'move',
        pathBefore: 'docs/a.txt',
        pathAfter: 'archive/a.txt',
        via: 'rest',
      });
    });
  });

  describe('[23] from が存在しない', () => {
    it('F-001/AC-27 from が存在しないとき 404(not-found)で、何も変わらず、記録は増えない', async () => {
      const before = snapshot(sourceDir);

      const response = await sendMove(app, 'docs/no-such-file.txt', 'docs/b.txt');

      await expectError(response, 404, 'not-found');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });
  });

  describe('[24] 変更後のパスに同名が在る', () => {
    it('F-001/AC-28 to に同名が在るとき 409 で、本文は {"error":{"code":"conflict","message":<文字列>,"path":<変更後のパス>}}', async () => {
      const response = await sendMove(app, 'docs/a.txt', 'docs/other.txt');

      const error = await expectError(response, 409, 'conflict');
      expect(error.path).toBe('docs/other.txt');
    });

    it('F-001/AC-28 409 のとき、どちらのファイルも変わらず、記録は増えない', async () => {
      const before = snapshot(sourceDir);

      const response = await sendMove(app, 'docs/a.txt', 'docs/other.txt');

      expect(response.status).toBe(409);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.readFileSync(sourceFile('docs/other.txt'), 'utf8')).toBe(OTHER_CONTENT);
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });
  });

  describe('[25] 原本ディレクトリの外', () => {
    it('F-001/AC-31 from が ../x(実在するファイル)のとき 400(outside-root)で、何も変わらない', async () => {
      fs.writeFileSync(path.join(tempRoot, 'x'), 'outside the source root\n');
      const before = snapshotAll();

      const response = await sendMove(app, '../x', 'docs/x.txt');

      await expectError(response, 400, 'outside-root');
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-31 to が ../x のとき 400(outside-root)で、from のファイルは動かず、原本の外に何も現れない', async () => {
      const before = snapshotAll();

      const response = await sendMove(app, 'docs/a.txt', '../x');

      await expectError(response, 400, 'outside-root');
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(path.join(tempRoot, 'x'))).toBe(false);
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-31 from が絶対パス(原本の外の実在するファイル)のとき 400(outside-root)で、何も変わらない', async () => {
      const outside = path.join(tempRoot, 'x');
      fs.writeFileSync(outside, 'outside the source root\n');
      const before = snapshotAll();

      const response = await sendMove(app, outside, 'docs/x.txt');

      await expectError(response, 400, 'outside-root');
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-31 to が絶対パス(原本の外)のとき 400(outside-root)で、何も変わらない', async () => {
      const outside = path.join(tempRoot, 'outside', 'x.txt');
      const before = snapshotAll();

      const response = await sendMove(app, 'docs/a.txt', outside);

      await expectError(response, 400, 'outside-root');
      expect(fs.existsSync(outside)).toBe(false);
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });
  });

  describe('[26] 定義に合わない本文', () => {
    it.each<[string, string | undefined]>([
      ['from が無い', JSON.stringify({ to: 'docs/b.txt' })],
      ['to が無い', JSON.stringify({ from: 'docs/a.txt' })],
      ['from が数値', JSON.stringify({ from: 1, to: 'docs/b.txt' })],
      ['本文が JSON でない', 'from=docs/a.txt&to=docs/b.txt'],
      ['本文が空', undefined],
    ])('Task-8 %sとき 400(invalid-request)で、何も変わらない', async (_label, body) => {
      const before = snapshot(sourceDir);

      const response = await sendMoveRaw(app, body);

      await expectError(response, 400, 'invalid-request');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('Task-8 from がディレクトリのとき 400(not-a-file)で、何も変わらない', async () => {
      const before = snapshot(sourceDir);

      const response = await sendMove(app, 'docs/sub', 'docs/sub2');

      await expectError(response, 400, 'not-a-file');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });
  });

  describe('[27] mover を渡さない', () => {
    it('Task-8 deps.mover を渡さないとき、POST /api/files/move は 503(files-unavailable)で、何も変わらない', async () => {
      const plain = createApp({ source, history, trash });
      const before = snapshot(sourceDir);

      const response = await sendMove(plain, 'docs/a.txt', 'docs/b.txt');

      await expectError(response, 503, 'files-unavailable');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });
  });

  describe('[28] 操作履歴の取得', () => {
    it('F-001/AC-13 GET /api/history は 200 で、本文は {"items":[…]}。各項目は seq・at・kind・pathBefore・pathAfter・via を持つ', async () => {
      expect((await sendMove(app, 'docs/a.txt', 'docs/b.txt')).status).toBe(200);

      const items = await historyItems();

      expect(items).toHaveLength(1);
      const item = items[0] as Json;
      expect(Object.keys(item)).toEqual(
        expect.arrayContaining(['seq', 'at', 'kind', 'pathBefore', 'pathAfter', 'via']),
      );
      expect(item).toMatchObject({
        seq: 1,
        at: CLOCK_VALUE,
        kind: 'rename',
        pathBefore: 'docs/a.txt',
        pathAfter: 'docs/b.txt',
        via: 'rest',
      });
    });

    it('Task-8 監査ログ: REST から行ったリネーム・移動・削除・復元が、この順に記録され、新しい順に返る', async () => {
      expect((await sendMove(app, 'docs/a.txt', 'docs/b.txt')).status).toBe(200);
      expect((await sendMove(app, 'docs/b.txt', 'archive/b.txt')).status).toBe(200);
      const deleted = await send(app, filesUrl('archive/b.txt'), { method: 'DELETE' });
      expect(deleted.status).toBe(200);
      const id = ((await deleted.json()) as Json)['id'];
      expect(typeof id).toBe('string');
      const restored = await send(app, `/api/trash/${encodeURIComponent(id as string)}/restore`, { method: 'POST' });
      expect(restored.status).toBe(200);

      const items = await historyItems();

      expect(items).toHaveLength(4);
      expect(items[0]).toMatchObject({
        kind: 'restore',
        pathBefore: 'archive/b.txt',
        pathAfter: 'archive/b.txt',
        via: 'rest',
      });
      expect(items[1]).toMatchObject({ kind: 'delete', pathBefore: 'archive/b.txt', pathAfter: null, via: 'rest' });
      expect(items[2]).toMatchObject({
        kind: 'move',
        pathBefore: 'docs/b.txt',
        pathAfter: 'archive/b.txt',
        via: 'rest',
      });
      expect(items[3]).toMatchObject({ kind: 'rename', pathBefore: 'docs/a.txt', pathAfter: 'docs/b.txt', via: 'rest' });
      expect(items.map((item) => item['seq'])).toEqual([4, 3, 2, 1]);
      for (const item of items) {
        expect(item['at']).toBe(CLOCK_VALUE);
      }
    });
  });

  describe('[29] limit', () => {
    async function threeMoves(): Promise<void> {
      expect((await sendMove(app, 'docs/a.txt', 'docs/b.txt')).status).toBe(200);
      expect((await sendMove(app, 'docs/b.txt', 'docs/c.txt')).status).toBe(200);
      expect((await sendMove(app, 'docs/c.txt', 'archive/c.txt')).status).toBe(200);
    }

    it('Task-8 GET /api/history?limit=2 は新しい 2 件', async () => {
      await threeMoves();

      const items = await historyItems(`${HISTORY_PATH}?limit=2`);

      expect(items.map((item) => item['seq'])).toEqual([3, 2]);
      expect(items.map((item) => item['pathBefore'])).toEqual(['docs/c.txt', 'docs/b.txt']);
    });

    it.each([['0'], ['-1'], ['abc'], ['1.5']])(
      'Task-8 limit=%s(正の整数でない)は 400(invalid-request)',
      async (limit) => {
        await threeMoves();

        const response = await send(app, `${HISTORY_PATH}?limit=${encodeURIComponent(limit)}`);

        await expectError(response, 400, 'invalid-request');
      },
    );

    it('Task-8 limit=1001 は 400(invalid-request。上限は 1000)', async () => {
      const response = await send(app, `${HISTORY_PATH}?limit=1001`);

      await expectError(response, 400, 'invalid-request');
    });

    it('Task-8 limit=1000(上限)は 200', async () => {
      await threeMoves();

      const items = await historyItems(`${HISTORY_PATH}?limit=1000`);

      expect(items.map((item) => item['seq'])).toEqual([3, 2, 1]);
    });
  });

  describe('[30] history を渡さない', () => {
    it('Task-8 deps.history を渡さないとき、GET /api/history は 503(history-unavailable)', async () => {
      const plain = createApp({ source, mover, trash });

      const response = await send(plain, HISTORY_PATH);

      await expectError(response, 503, 'history-unavailable');
    });
  });

  describe('[31] Host と Origin の検査', () => {
    it('Task-8 Host が evil.example の POST /api/files/move は 403(forbidden-host)で、移動は実行されない', async () => {
      const before = snapshot(sourceDir);

      const response = await sendMove(app, 'docs/a.txt', 'docs/b.txt', { host: 'evil.example' });

      await expectError(response, 403, 'forbidden-host');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('Task-8 Origin が https://evil.example の POST /api/files/move は 403(forbidden-origin)で、移動は実行されない', async () => {
      const before = snapshot(sourceDir);

      const response = await sendMove(app, 'docs/a.txt', 'docs/b.txt', {
        headers: { origin: 'https://evil.example' },
      });

      await expectError(response, 403, 'forbidden-origin');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('Task-8 Host が evil.example の GET /api/history は 403(forbidden-host)', async () => {
      const response = await send(app, HISTORY_PATH, { host: 'evil.example' });

      await expectError(response, 403, 'forbidden-host');
    });

    it('Task-8 Origin が https://evil.example の GET /api/history は 403(forbidden-origin)', async () => {
      const response = await send(app, HISTORY_PATH, { headers: { origin: 'https://evil.example' } });

      await expectError(response, 403, 'forbidden-origin');
    });
  });

  describe('[32] OpenAPI', () => {
    async function openApiDocument(): Promise<Json> {
      const response = await send(app, OPENAPI);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isObject(body)).toBe(true);
      const document = body as Json;
      expect(isObject(document['paths'])).toBe(true);
      return document;
    }

    it("Task-8 OpenAPI の文書の paths['/api/files/move'].post の responses に 200・400・404・409 がある", async () => {
      const document = await openApiDocument();

      expect(Object.keys(document['paths'] as Json)).toContain(MOVE_PATH);
      const pathItem = deref(document, (document['paths'] as Json)[MOVE_PATH]);
      expect(Object.keys(pathItem)).toContain('post');
      const operation = deref(document, pathItem['post']);
      expect(isObject(operation['responses'])).toBe(true);
      expect(Object.keys(operation['responses'] as Json)).toEqual(
        expect.arrayContaining(['200', '400', '404', '409']),
      );
    });

    it("Task-8 OpenAPI の文書に paths['/api/history'].get がある", async () => {
      const document = await openApiDocument();

      expect(Object.keys(document['paths'] as Json)).toContain(HISTORY_PATH);
      const pathItem = deref(document, (document['paths'] as Json)[HISTORY_PATH]);
      expect(Object.keys(pathItem)).toContain('get');
    });

    it('Task-8 listApiRoutes が { method: POST, path: /api/files/move } と { method: GET, path: /api/history } を含む', () => {
      const keys = listApiRoutes(app).map((route) => `${route.method} ${route.path}`);

      expect(keys).toContain(`POST ${MOVE_PATH}`);
      expect(keys).toContain(`GET ${HISTORY_PATH}`);
    });
  });

  describe('[33] 操作履歴を消す・書き換える経路を持たない', () => {
    it.each([['DELETE'], ['POST'], ['PUT']])('Task-8 %s /api/history は 404 で、記録は変わらない', async (method) => {
      expect((await sendMove(app, 'docs/a.txt', 'docs/b.txt')).status).toBe(200);
      const before = history.list().map((record) => ({ ...record }));

      const response = await send(app, HISTORY_PATH, {
        method,
        ...(method === 'DELETE' ? {} : { headers: { 'content-type': 'application/json' }, body: '{}' }),
      });

      expect(response.status).toBe(404);
      expect(history.list().map((record) => ({ ...record }))).toEqual(before);
    });
  });
});
