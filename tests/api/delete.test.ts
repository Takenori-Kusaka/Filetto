import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { openTrash } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

const LOCAL_HOST = '127.0.0.1:8787';
const OPENAPI = '/api/openapi.json';
const CLOCK_VALUE = '2026-01-02T03:04:05.678Z';
const A_CONTENT = 'content of docs/a.txt\n';

type Json = Record<string, unknown>;

interface RequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly host?: string;
}

async function send(app: Hono, target: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  headers['host'] = options.host ?? LOCAL_HOST;
  return await app.request(target, { method: options.method ?? 'GET', headers });
}

function filesUrl(relativePath: string): string {
  return `/api/files?path=${encodeURIComponent(relativePath)}`;
}

async function sendDelete(app: Hono, relativePath: string, options: RequestOptions = {}): Promise<Response> {
  return await send(app, filesUrl(relativePath), { ...options, method: 'DELETE' });
}

/** The response must be an error of the promised shape; returns the code. */
async function expectError(response: Response, status: number, code: string | readonly string[]): Promise<string> {
  expect(response.status).toBe(status);
  const body = JSON.parse(await response.text()) as { error?: { code?: unknown; message?: unknown } };
  expect(typeof body.error).toBe('object');
  expect(body.error).not.toBeNull();
  if (typeof code === 'string') expect(body.error?.code).toBe(code);
  else expect(code).toContain(body.error?.code);
  expect(typeof body.error?.message).toBe('string');
  return String(body.error?.code);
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

describe('削除の REST API(DELETE /api/files)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledger: Ledger;
  let trash: Trash;
  let app: Hono;

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-delete-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
    fs.mkdirSync(trashDir);
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.mkdirSync(path.join(tempRoot, 'outside'));
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'guide.md'), '# guide\n');
    fs.writeFileSync(path.join(tempRoot, 'outside', 'x'), 'outside');

    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    const source = await openSourceRoot(sourceDir);
    trash = await openTrash({ source, trashPath: trashDir, ledger, clock: () => new Date(CLOCK_VALUE) });
    app = createApp({ source, trash });
  });

  afterEach(() => {
    try {
      ledger.close();
    } catch {
      // cleanup only
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function makeAppWithoutTrash(): Promise<Hono> {
    return createApp({ source: await openSourceRoot(sourceDir) });
  }

  describe('[12] 削除', () => {
    it('F-001/AC-2 DELETE /api/files?path=docs/a.txt は 200 で、本文は id・originalPath・deletedAt・size', async () => {
      const response = await sendDelete(app, 'docs/a.txt');

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type') ?? '').toContain('application/json');
      const body: unknown = await response.json();
      expect(isObject(body)).toBe(true);
      const item = body as Json;
      expect(Object.keys(item).sort()).toEqual(['deletedAt', 'id', 'originalPath', 'size']);
      expect(item['originalPath']).toBe('docs/a.txt');
      expect(item['deletedAt']).toBe(CLOCK_VALUE);
      expect(item['size']).toBe(Buffer.byteLength(A_CONTENT));
      expect(typeof item['id']).toBe('string');
      expect((item['id'] as string).length).toBeGreaterThan(0);
    });

    it('F-001/AC-2 削除の後、原本ディレクトリからファイルが消え、trash.list() に 1 件増える', async () => {
      const before = snapshot(sourceDir);
      const removedLine = before.find((line) => line.startsWith('file docs/a.txt '));
      expect(removedLine).toBeDefined();
      expect(await trash.list()).toHaveLength(0);

      const response = await sendDelete(app, 'docs/a.txt');

      expect(response.status).toBe(200);
      const body = (await response.json()) as Json;
      expect(fs.existsSync(path.join(sourceDir, 'docs', 'a.txt'))).toBe(false);
      expect(snapshot(sourceDir)).toEqual(before.filter((line) => line !== removedLine));
      const items = await trash.list();
      expect(items).toHaveLength(1);
      expect(items[0]).toEqual(body);
    });

    it('F-001/AC-2 削除したファイルの実体は、同じ内容でゴミ箱のディレクトリの下に在る', async () => {
      const expected = snapshot(sourceDir)
        .find((line) => line.startsWith('file docs/a.txt '))
        ?.split(' ')
        .pop();

      await sendDelete(app, 'docs/a.txt');

      const hashes = snapshot(trashDir)
        .filter((line) => line.startsWith('file '))
        .map((line) => line.split(' ').pop());
      expect(hashes.filter((hash) => hash === expected)).toHaveLength(1);
    });
  });

  describe('[13] 存在しないパス', () => {
    it.each([
      ['docs/nope.txt'],
      ['nope'],
    ])('F-001/AC-27 存在しないパス %s は 404(not-found)で、原本ディレクトリは変わらない', async (target) => {
      const before = snapshot(sourceDir);

      const response = await sendDelete(app, target);

      await expectError(response, 404, 'not-found');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(await trash.list()).toEqual([]);
    });

    it('F-001/AC-27 削除済みのパスへの 2 回目の削除は 404(not-found)', async () => {
      expect((await sendDelete(app, 'docs/a.txt')).status).toBe(200);

      const response = await sendDelete(app, 'docs/a.txt');

      await expectError(response, 404, 'not-found');
      expect(await trash.list()).toHaveLength(1);
    });
  });

  describe('[14] 受け付けない要求', () => {
    it('Task-4 ディレクトリを指すパスは 400(not-a-file)で、原本ディレクトリは変わらない', async () => {
      const before = snapshot(sourceDir);

      const response = await sendDelete(app, 'docs');

      await expectError(response, 400, 'not-a-file');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(await trash.list()).toEqual([]);
    });

    it('Task-4 path を省いた要求は 400(invalid-request か not-a-file)で、原本ディレクトリは変わらない', async () => {
      const before = snapshot(sourceDir);

      const response = await send(app, '/api/files', { method: 'DELETE' });

      await expectError(response, 400, ['invalid-request', 'not-a-file']);
      expect(snapshot(sourceDir)).toEqual(before);
      expect(await trash.list()).toEqual([]);
    });

    it.each([
      ['../x'],
      ['../outside/x'],
      ['/etc/passwd'],
    ])('Task-4 原本の外を指すパス %s は 400(outside-root)で、原本ディレクトリも外のファイルも変わらない', async (target) => {
      const before = snapshot(sourceDir);

      const response = await sendDelete(app, target);

      await expectError(response, 400, 'outside-root');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(fs.readFileSync(path.join(tempRoot, 'outside', 'x'), 'utf8')).toBe('outside');
      expect(await trash.list()).toEqual([]);
    });
  });

  describe('[15] trash を渡さない', () => {
    it('Task-4 createApp({ source }) では DELETE は 503(trash-unavailable)で、原本ディレクトリは変わらない', async () => {
      const plain = await makeAppWithoutTrash();
      const before = snapshot(sourceDir);

      const response = await sendDelete(plain, 'docs/a.txt');

      await expectError(response, 503, 'trash-unavailable');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(fs.readFileSync(path.join(sourceDir, 'docs', 'a.txt'), 'utf8')).toBe(A_CONTENT);
    });
  });

  describe('[16] Host と Origin の検査', () => {
    it('Task-4 Host が evil.example の DELETE は 403(forbidden-host)で、ファイルは残る', async () => {
      const before = snapshot(sourceDir);

      const response = await sendDelete(app, 'docs/a.txt', { host: 'evil.example' });

      await expectError(response, 403, 'forbidden-host');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(await trash.list()).toEqual([]);
    });

    it('Task-4 Origin が https://evil.example の DELETE は 403(forbidden-origin)で、ファイルは残る', async () => {
      const before = snapshot(sourceDir);

      const response = await sendDelete(app, 'docs/a.txt', { headers: { origin: 'https://evil.example' } });

      await expectError(response, 403, 'forbidden-origin');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(await trash.list()).toEqual([]);
    });

    it('Task-4 許可された Origin からの事前確認(OPTIONS、Access-Control-Request-Method: DELETE)は 204 で、Access-Control-Allow-Methods が DELETE を含む', async () => {
      const before = snapshot(sourceDir);

      const response = await send(app, filesUrl('docs/a.txt'), {
        method: 'OPTIONS',
        headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'DELETE' },
      });

      expect(response.status).toBe(204);
      const methods = (response.headers.get('access-control-allow-methods') ?? '')
        .split(',')
        .map((method) => method.trim().toUpperCase());
      expect(methods).toContain('DELETE');
      expect(snapshot(sourceDir)).toEqual(before);
    });
  });

  describe('[17] OpenAPI', () => {
    it("Task-4 OpenAPI の文書の paths['/api/files'] に delete があり、responses に 200・400・404 がある", async () => {
      const response = await send(app, OPENAPI);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isObject(body)).toBe(true);
      const document = body as Json;

      expect(isObject(document['paths'])).toBe(true);
      const pathItem = deref(document, (document['paths'] as Json)['/api/files']);
      expect(Object.keys(pathItem)).toContain('delete');
      const operation = deref(document, pathItem['delete']);
      expect(isObject(operation['responses'])).toBe(true);
      expect(Object.keys(operation['responses'] as Json)).toEqual(expect.arrayContaining(['200', '400', '404']));
    });

    it('Task-4 listApiRoutes が { method: DELETE, path: /api/files } を含む', () => {
      const keys = listApiRoutes(app).map((route) => `${route.method} ${route.path}`);

      expect(keys).toContain('DELETE /api/files');
    });
  });

  describe('[18] 読み取りの経路', () => {
    it('Task-4 trash を渡しても、health・files(一覧)・openapi.json は今までどおり 200', async () => {
      const health = await send(app, '/api/health');
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: 'ok' });

      const files = await send(app, filesUrl('docs'));
      expect(files.status).toBe(200);
      const body = (await files.json()) as { path: string; entries: Array<{ path: string }> };
      expect(body.path).toBe('docs');
      expect(body.entries.map((entry) => entry.path)).toEqual(['docs/a.txt', 'docs/guide.md']);

      expect((await send(app, '/api/files')).status).toBe(200);
      expect((await send(app, OPENAPI)).status).toBe(200);
    });

    it('Task-4 trash を渡しても、GET の 404 と 400(outside-root)は今までどおり', async () => {
      await expectError(await send(app, filesUrl('nope')), 404, 'not-found');
      await expectError(await send(app, filesUrl('../x')), 400, 'outside-root');
    });

    it('Task-4 削除したファイルは、その後の GET /api/files?path=docs の一覧に現れない', async () => {
      expect((await sendDelete(app, 'docs/a.txt')).status).toBe(200);

      const files = await send(app, filesUrl('docs'));

      expect(files.status).toBe(200);
      const body = (await files.json()) as { entries: Array<{ path: string }> };
      expect(body.entries.map((entry) => entry.path)).toEqual(['docs/guide.md']);
    });
  });
});
