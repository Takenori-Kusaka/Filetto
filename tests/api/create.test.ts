import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { serve } from '@hono/node-server';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import { CreateError, openFileCreator, openFileKeys } from '../../src/files/index.js';
import type { CreateErrorCode, FileCreator } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { start } from '../../src/server/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

// One test opens the Lore storage.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

type Json = Record<string, unknown>;

const LOCAL_HOST = '127.0.0.1:8787';
const LIMIT = 4 * 1024 * 1024;
const A_CONTENT = 'content of docs/a.txt\n';
const BINARY = Uint8Array.from([0, 255, 13, 10, 26, 128, 0]);

const contentUrl = (relativePath: string): string => `/api/files/content?path=${encodeURIComponent(relativePath)}`;

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function snapshot(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .map((dirent) => {
      const absolute = path.join(dirent.parentPath, dirent.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      return dirent.isFile() ? `file ${relative} ${sha256(fs.readFileSync(absolute))}` : `dir  ${relative}`;
    })
    .sort();
}

async function waitFor(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timed out while waiting for: ${what}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function postJson(app: Hono, target: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return await app.request(target, {
    method: 'POST',
    headers: { host: LOCAL_HOST, 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function postContent(app: Hono, target: string, body: BodyInit, headers: Record<string, string> = {}): Promise<Response> {
  const init = {
    method: 'POST',
    headers: { host: LOCAL_HOST, 'content-type': 'application/octet-stream', ...headers },
    body,
    duplex: 'half',
  };
  return await app.request(target, init as RequestInit);
}

async function expectError(response: Response, status: number, code: string): Promise<Json> {
  const body = (await response.json()) as { error?: Json };
  expect({ status: response.status, code: body.error?.['code'] }).toEqual({ status, code });
  expect(typeof body.error?.['message']).toBe('string');
  return body.error as Json;
}

describe('作成・アップロード・コピーの REST API', () => {
  let tempRoot: string;
  let sourceDir: string;
  let stagingPath: string;
  let ledger: Ledger;
  let source: SourceRoot;
  let history: History;
  let app: Hono;

  /** One valid request for each route */
  const requests: ReadonlyArray<readonly [string, (target: Hono, headers?: Record<string, string>) => Promise<Response>]> = [
    ['POST /api/folders', (target, headers) => postJson(target, '/api/folders', { path: 'docs/new' }, headers)],
    ['POST /api/files/content', (target, headers) => postContent(target, contentUrl('docs/new'), BINARY, headers)],
    ['POST /api/files/copy', (target, headers) => postJson(target, '/api/files/copy', { from: 'docs/a.txt', to: 'docs/new' }, headers)],
  ];

  function openCreator(maxUploadBytes: number): FileCreator {
    return openFileCreator({ source, history, fileKeys: openFileKeys(ledger), stagingPath, maxUploadBytes });
  }

  function staged(): string[] {
    return fs.existsSync(stagingPath) ? fs.readdirSync(stagingPath) : [];
  }

  async function namesIn(folder: string): Promise<unknown[]> {
    const response = await app.request(`/api/files?path=${encodeURIComponent(folder)}`, { headers: { host: LOCAL_HOST } });
    expect(response.status).toBe(200);
    return ((await response.json()) as { entries: Json[] }).entries.map((entry) => entry['name']);
  }

  async function expectNothingPlaced(before: readonly string[]): Promise<void> {
    expect(snapshot(sourceDir)).toEqual(before);
    expect(staged()).toEqual([]);
    expect(history.list()).toEqual([]);
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-create-api-')));
    sourceDir = path.join(tempRoot, 'source');
    stagingPath = path.join(tempRoot, 'staging');
    fs.mkdirSync(path.join(sourceDir, 'docs', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    source = await openSourceRoot(sourceDir);
    history = openHistory({ ledger });
    app = createApp({ source, history, creator: openCreator(LIMIT) });
  });

  afterEach(() => {
    try {
      ledger.close();
    } catch {
      // cleanup only
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('成功', () => {
    it('(F-006 基準 1) POST /api/folders は 201 で { path } を返し、フォルダーを作る', async () => {
      const response = await postJson(app, '/api/folders', { path: 'docs/新規' });

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ path: 'docs/新規' });
      expect(fs.readdirSync(path.join(sourceDir, 'docs', '新規'))).toEqual([]);
    });

    it('(F-006 基準 2) POST /api/files/content は 201 で { path, size, sha256 } を返し、本文をそのまま置く', async () => {
      const response = await postContent(app, contentUrl('docs/新 規&1.bin'), BINARY, { 'content-length': String(BINARY.length) });

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ path: 'docs/新 規&1.bin', size: BINARY.length, sha256: sha256(BINARY) });
      expect(sha256(fs.readFileSync(path.join(sourceDir, 'docs', '新 規&1.bin')))).toBe(sha256(BINARY));
    });

    it('(F-006 基準 2) 本文が空でも 201 で、0 バイトのファイルを置く', async () => {
      const response = await app.request(contentUrl('docs/zero'), {
        method: 'POST',
        headers: { host: LOCAL_HOST, 'content-type': 'application/octet-stream', 'content-length': '0' },
      });

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ path: 'docs/zero', size: 0, sha256: sha256('') });
      expect(fs.statSync(path.join(sourceDir, 'docs', 'zero')).size).toBe(0);
    });

    it.each([
      ['ファイル', 'file', 'docs/a.txt', 'docs/b.txt'],
      ['フォルダー', 'directory', 'docs', 'docs-2'],
    ])('(F-006 基準 5・6) POST /api/files/copy は 201 で { kind, from, to } を返す: %s', async (_label, kind, from, to) => {
      const response = await postJson(app, '/api/files/copy', { from, to });

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ kind, from, to });
      const copied = kind === 'file' ? to : `${to}/a.txt`;
      expect(fs.readFileSync(path.join(sourceDir, copied), 'utf8')).toBe(A_CONTENT);
    });

    it('(F-006 基準 13) 3 つの操作が via: rest で履歴に残り、GET /api/history で読める', async () => {
      expect((await postJson(app, '/api/folders', { path: 'f' })).status).toBe(201);
      expect((await postContent(app, contentUrl('u'), BINARY)).status).toBe(201);
      expect((await postJson(app, '/api/files/copy', { from: 'u', to: 'c' })).status).toBe(201);

      const response = await app.request('/api/history', { headers: { host: LOCAL_HOST } });

      expect(response.status).toBe(200);
      const { items } = (await response.json()) as { items: Json[] };
      expect(items.map(({ kind, pathBefore, pathAfter, via }) => [kind, pathBefore, pathAfter, via])).toEqual([
        ['copy', 'u', 'c', 'rest'],
        ['upload', 'u', 'u', 'rest'],
        ['create-folder', 'f', 'f', 'rest'],
      ]);
    });
  });

  describe('誤り', () => {
    it.each<[CreateErrorCode, number, string]>([
      ['not-found', 404, 'not-found'],
      ['conflict', 409, 'conflict'],
      ['into-itself', 400, 'into-itself'],
      ['invalid-name', 400, 'invalid-name'],
      ['too-large', 413, 'too-large'],
      ['failed', 500, 'internal'],
    ])('(F-006 基準 3・4・9・10) 部品の誤り %s は、どの経路でも %i(%s)', async (code, status, responseCode) => {
      const fail = async (): Promise<never> => {
        throw code === 'conflict' ? new CreateError(code, 'message', 'docs/taken') : new CreateError(code, 'message');
      };
      const failing = createApp({ source, history, creator: { createFolder: fail, upload: fail, copy: fail } });

      for (const [, request] of requests) {
        const error = await expectError(await request(failing), status, responseCode);
        if (code === 'conflict') expect(error['path']).toBe('docs/taken');
      }
    });

    it.each<[string, (target: Hono) => Promise<Response>]>([
      ['folders', (target) => postJson(target, '/api/folders', { path: '../x' })],
      ['content', (target) => postContent(target, contentUrl('../x'), BINARY)],
      ['copy の元', (target) => postJson(target, '/api/files/copy', { from: '../ledger/ledger.db', to: 'docs/x' })],
      ['copy の先', (target) => postJson(target, '/api/files/copy', { from: 'docs/a.txt', to: '../x' })],
    ])('(F-006 基準 11) 原本ディレクトリの外を指すパスは 400(outside-root)で、ディスクを変えない: %s', async (_label, request) => {
      const before = snapshot(sourceDir);

      await expectError(await request(app), 400, 'outside-root');

      await expectNothingPlaced(before);
      expect(fs.existsSync(path.join(tempRoot, 'x'))).toBe(false);
    });

    it.each<[string, (target: Hono) => Promise<Response>]>([
      ['folders の path が無い', (target) => postJson(target, '/api/folders', {})],
      ['folders の本文が JSON でない', (target) => postJson(target, '/api/folders', 'path=docs/new')],
      ['content の path が無い', (target) => postContent(target, '/api/files/content', BINARY)],
      ['copy の from が無い', (target) => postJson(target, '/api/files/copy', { to: 'docs/new' })],
      ['copy の to が無い', (target) => postJson(target, '/api/files/copy', { from: 'docs/a.txt' })],
    ])('%sとき 400(invalid-request)で、何も変えない', async (_label, request) => {
      const before = snapshot(sourceDir);

      await expectError(await request(app), 400, 'invalid-request');

      await expectNothingPlaced(before);
    });

    it.each([['3'], ['100']])('(F-006 基準 3) Content-Length(%s)と本文の大きさ(7)が違えば 500(internal)で、何も置かない', async (length) => {
      const before = snapshot(sourceDir);

      await expectError(await postContent(app, contentUrl('docs/new'), BINARY, { 'content-length': length }), 500, 'internal');

      await expectNothingPlaced(before);
    });

    it('(F-006 基準 4) 上限を超える本文は、Content-Length が在っても無くても 413(too-large)で、何も置かない。ちょうどは置く', async () => {
      const small = createApp({ source, history, creator: openCreator(8) });
      const before = snapshot(sourceDir);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(8));
          controller.enqueue(new Uint8Array(1));
          controller.close();
        },
      });

      await expectError(await postContent(small, contentUrl('docs/new'), stream), 413, 'too-large');
      await expectError(await postContent(small, contentUrl('docs/new'), new Uint8Array(9), { 'content-length': '9' }), 413, 'too-large');
      await expectNothingPlaced(before);

      expect((await postContent(small, contentUrl('docs/new'), new Uint8Array(8), { 'content-length': '8' })).status).toBe(201);
    });

    it('creator を渡さないとき、3 つの経路は 503(files-unavailable)', async () => {
      const plain = createApp({ source, history });

      for (const [, request] of requests) await expectError(await request(plain), 503, 'files-unavailable');
    });

    it.each(requests)('許していない Origin からの %s は 403(forbidden-origin)で、何も変えない', async (_name, request) => {
      const before = snapshot(sourceDir);

      await expectError(await request(app, { origin: 'https://evil.example' }), 403, 'forbidden-origin');

      await expectNothingPlaced(before);
    });
  });

  describe('OpenAPI', () => {
    it.each([
      ['/api/folders', ['201', '400', '409', '503']],
      ['/api/files/content', ['201', '400', '409', '413', '503']],
      ['/api/files/copy', ['201', '400', '404', '409', '503']],
    ])('文書と経路の一覧に POST %s が在る', async (route, statuses) => {
      const response = await app.request('/api/openapi.json', { headers: { host: LOCAL_HOST } });
      const document = (await response.json()) as { paths: Record<string, { post?: { responses: Json } }> };

      expect(Object.keys(document.paths[route]?.post?.responses ?? {})).toEqual(expect.arrayContaining(statuses));
      expect(listApiRoutes(app).map(({ method, path: target }) => `${method} ${target}`)).toContain(`POST ${route}`);
    });
  });

  describe('実際の HTTP', () => {
    let server: http.Server | undefined;
    let port: number;

    beforeEach(async () => {
      port = await new Promise<number>((resolve) => {
        server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info: AddressInfo) => resolve(info.port)) as http.Server;
      });
    });

    afterEach(async () => {
      const opened = server;
      server = undefined;
      if (opened === undefined) return;
      const closed = new Promise<void>((resolve) => opened.close(() => resolve()));
      opened.closeAllConnections();
      await closed;
    });

    async function uploadOverHttp(relativePath: string, body: Uint8Array<ArrayBuffer>): Promise<{ status: number; body: unknown }> {
      const response = await fetch(`http://127.0.0.1:${port}${contentUrl(relativePath)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body,
      });
      return { status: response.status, body: await response.json() };
    }

    it('(F-006 基準 2) 大きめの本文が、同じ SHA-256 で置かれる', async () => {
      const body = Uint8Array.from({ length: 1_500_000 }, (_, index) => (index * 31 + (index >> 8)) % 256);

      expect(await uploadOverHttp('docs/large.bin', body)).toEqual({
        status: 201,
        body: { path: 'docs/large.bin', size: body.length, sha256: sha256(body) },
      });
      expect(sha256(fs.readFileSync(path.join(sourceDir, 'docs', 'large.bin')))).toBe(sha256(body));
    });

    it.each<[string, Record<string, string>]>([
      ['Content-Length つき', { 'content-length': String(2 * 1024 * 1024) }],
      ['Content-Length なし(chunked)', { 'transfer-encoding': 'chunked' }],
    ])('(F-006 基準 3) 送信の途中で接続を切ると、一覧に何も現れず、書きかけも残らない: %s', async (_label, headers) => {
      const before = snapshot(sourceDir);
      const request = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: contentUrl('docs/cut.bin'),
        headers: { 'content-type': 'application/octet-stream', ...headers },
      });
      request.on('error', () => {
        // The test cuts the connection itself
      });
      try {
        request.write(Buffer.alloc(1024 * 1024, 1));
        await waitFor('the partial file in the staging folder', () => staged().length > 0);
        expect(await namesIn('docs')).toEqual(['a.txt', 'sub']);
      } finally {
        request.destroy();
      }

      await waitFor('the partial file to be removed', () => staged().length === 0);
      expect(await namesIn('docs')).toEqual(['a.txt', 'sub']);
      await expectNothingPlaced(before);
      // The same path can be used again
      expect((await uploadOverHttp('docs/cut.bin', BINARY)).status).toBe(201);
    });
  });

  describe('起動(start)を通した上限', () => {
    async function boot(value: string): ReturnType<typeof start> {
      return await start({
        env: {
          FILETTO_SOURCE_PATH: sourceDir,
          FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
          FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
          FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
          FILETTO_MAX_UPLOAD_BYTES: value,
        },
        stderr: { write: () => true },
        listen: false,
        ingestion: false,
      });
    }

    it('(F-006 基準 4) FILETTO_MAX_UPLOAD_BYTES の値が、アップロードの上限になる', async () => {
      const result = await boot('4');
      if (!result.ok) throw new Error('the server must start');
      try {
        const upload = (size: number): Promise<Response> =>
          result.running.handle(
            new Request(`http://${LOCAL_HOST}${contentUrl(`docs/${size}.bin`)}`, {
              method: 'POST',
              headers: { host: LOCAL_HOST, 'content-type': 'application/octet-stream' },
              body: new Uint8Array(size),
            }),
          );

        await expectError(await upload(5), 413, 'too-large');
        expect((await upload(4)).status).toBe(201);
        expect(await namesIn('docs')).toEqual(['4.bin', 'a.txt', 'sub']);
      } finally {
        await result.running.close();
      }
    });

    it('(F-006 基準 4) 解釈できない値なら、起動を中止する(終了コード 78)', async () => {
      const result = await boot('abc');
      if (result.ok) await result.running.close();

      expect(result).toEqual({ ok: false, exitCode: 78 });
    });
  });
});
