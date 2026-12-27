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
const RESTORE_PATH = '/api/trash/{id}/restore';
const CLOCK_VALUE = '2026-01-02T03:04:05.678Z';
const A_CONTENT = 'content of docs/a.txt\n';

type Json = Record<string, unknown>;

interface RequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly host?: string;
}

interface ErrorBody {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly path?: unknown;
}

async function send(app: Hono, target: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  headers['host'] = options.host ?? LOCAL_HOST;
  return await app.request(target, { method: options.method ?? 'GET', headers });
}

function filesUrl(relativePath: string): string {
  return `/api/files?path=${encodeURIComponent(relativePath)}`;
}

function restoreUrl(id: string): string {
  return `/api/trash/${encodeURIComponent(id)}/restore`;
}

async function sendRestore(app: Hono, id: string, options: RequestOptions = {}): Promise<Response> {
  return await send(app, restoreUrl(id), { ...options, method: 'POST' });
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

describe('復元の REST API(POST /api/trash/{id}/restore)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledger: Ledger;
  let trash: Trash;
  let app: Hono;

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-restore-api-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
    fs.mkdirSync(trashDir);
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'guide.md'), '# guide\n');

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

  /** Deletes `docs/a.txt` through the API and returns the `id` of the response. */
  async function deleteA(): Promise<string> {
    const response = await send(app, filesUrl('docs/a.txt'), { method: 'DELETE' });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(typeof body['id']).toBe('string');
    expect(fs.existsSync(path.join(sourceDir, 'docs', 'a.txt'))).toBe(false);
    return body['id'] as string;
  }

  async function trashIds(): Promise<string[]> {
    return (await trash.list()).map((item) => item.id);
  }

  describe('[15] 復元', () => {
    it('F-001/AC-5 POST /api/trash/{id}/restore は 200 で、本文の originalPath が削除前のパス', async () => {
      const id = await deleteA();

      const response = await sendRestore(app, id);

      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isObject(body)).toBe(true);
      expect(body).toMatchObject({ originalPath: 'docs/a.txt' });
    });

    it('F-001/AC-5 復元の後、原本ディレクトリにファイルが戻り、GET /api/files?path=docs の一覧に現れる', async () => {
      const before = snapshot(sourceDir);
      const id = await deleteA();

      const response = await sendRestore(app, id);

      expect(response.status).toBe(200);
      expect(fs.readFileSync(path.join(sourceDir, 'docs', 'a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(snapshot(sourceDir)).toEqual(before);
      const files = await send(app, filesUrl('docs'));
      expect(files.status).toBe(200);
      const body = (await files.json()) as { entries: Array<{ path: string }> };
      expect(body.entries.map((entry) => entry.path)).toContain('docs/a.txt');
    });
  });

  describe('[16] 復元先に同名のファイルが在る', () => {
    it('F-001/AC-6 復元先に同名のファイルが在るとき 409(conflict)で、error.path が復元先のパス', async () => {
      const id = await deleteA();
      fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), 'occupant\n');

      const response = await sendRestore(app, id);

      const error = await expectError(response, 409, 'conflict');
      expect(error.path).toBe('docs/a.txt');
    });

    it('F-001/AC-6 409 のとき、原本ディレクトリは変わらず、項目はゴミ箱に残る', async () => {
      const id = await deleteA();
      fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), 'occupant\n');
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const response = await sendRestore(app, id);

      expect(response.status).toBe(409);
      expect(fs.readFileSync(path.join(sourceDir, 'docs', 'a.txt'), 'utf8')).toBe('occupant\n');
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(await trashIds()).toEqual([id]);
      expect(snapshot(trashDir)).toEqual(trashBefore);
    });
  });

  describe('[17] ゴミ箱に無い id', () => {
    it('F-001/AC-26 ゴミ箱に無い id は 404(not-found)で、原本ディレクトリもゴミ箱も変わらない', async () => {
      const id = await deleteA();
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const response = await sendRestore(app, 'no-such-item-zzq');

      await expectError(response, 404, 'not-found');
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(await trashIds()).toEqual([id]);
    });

    it('F-001/AC-26 既に復元した id への 2 回目の要求は 404(not-found)', async () => {
      const id = await deleteA();
      expect((await sendRestore(app, id)).status).toBe(200);
      const sourceBefore = snapshot(sourceDir);

      const response = await sendRestore(app, id);

      await expectError(response, 404, 'not-found');
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(fs.readFileSync(path.join(sourceDir, 'docs', 'a.txt'), 'utf8')).toBe(A_CONTENT);
    });
  });

  describe('[18] trash を渡さない', () => {
    it('Task-5 createApp({ source }) では POST は 503(trash-unavailable)で、項目はゴミ箱に残る', async () => {
      const id = await deleteA();
      const plain = createApp({ source: await openSourceRoot(sourceDir) });
      const sourceBefore = snapshot(sourceDir);

      const response = await sendRestore(plain, id);

      await expectError(response, 503, 'trash-unavailable');
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(await trashIds()).toEqual([id]);
    });
  });

  describe('[19] Host と Origin の検査', () => {
    it('Task-5 Host が evil.example の POST は 403(forbidden-host)で、項目はゴミ箱に残る', async () => {
      const id = await deleteA();
      const sourceBefore = snapshot(sourceDir);

      const response = await sendRestore(app, id, { host: 'evil.example' });

      await expectError(response, 403, 'forbidden-host');
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(await trashIds()).toEqual([id]);
    });

    it('Task-5 Origin が https://evil.example の POST は 403(forbidden-origin)で、項目はゴミ箱に残る', async () => {
      const id = await deleteA();
      const sourceBefore = snapshot(sourceDir);

      const response = await sendRestore(app, id, { headers: { origin: 'https://evil.example' } });

      await expectError(response, 403, 'forbidden-origin');
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(await trashIds()).toEqual([id]);
    });

    it('Task-5 許可された Origin からの事前確認(OPTIONS、Access-Control-Request-Method: POST)は 204 で、Access-Control-Allow-Methods が POST を含む', async () => {
      const id = await deleteA();
      const sourceBefore = snapshot(sourceDir);

      const response = await send(app, restoreUrl(id), {
        method: 'OPTIONS',
        headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' },
      });

      expect(response.status).toBe(204);
      const methods = (response.headers.get('access-control-allow-methods') ?? '')
        .split(',')
        .map((method) => method.trim().toUpperCase());
      expect(methods).toContain('POST');
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(await trashIds()).toEqual([id]);
    });
  });

  describe('[20] OpenAPI', () => {
    it("Task-5 OpenAPI の文書の paths['/api/trash/{id}/restore'] に post があり、responses に 200・404・409 がある", async () => {
      const response = await send(app, OPENAPI);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isObject(body)).toBe(true);
      const document = body as Json;

      expect(isObject(document['paths'])).toBe(true);
      expect(Object.keys(document['paths'] as Json)).toContain(RESTORE_PATH);
      const pathItem = deref(document, (document['paths'] as Json)[RESTORE_PATH]);
      expect(Object.keys(pathItem)).toContain('post');
      const operation = deref(document, pathItem['post']);
      expect(isObject(operation['responses'])).toBe(true);
      expect(Object.keys(operation['responses'] as Json)).toEqual(expect.arrayContaining(['200', '404', '409']));
    });

    it('Task-5 listApiRoutes が { method: POST, path: /api/trash/{id}/restore } を含む', () => {
      const keys = listApiRoutes(app).map((route) => `${route.method} ${route.path}`);

      expect(keys).toContain(`POST ${RESTORE_PATH}`);
    });
  });

  describe('[21] メソッド違い・経路違い', () => {
    it('Task-5 GET /api/trash/{id}/restore は 404 で、何も変わらない', async () => {
      const id = await deleteA();
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const response = await send(app, restoreUrl(id));

      expect(response.status).toBe(404);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(await trashIds()).toEqual([id]);
    });

    it('Task-5 POST /api/trash/{id} は 404 で、何も変わらない', async () => {
      const id = await deleteA();
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const response = await send(app, `/api/trash/${encodeURIComponent(id)}`, { method: 'POST' });

      expect(response.status).toBe(404);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(await trashIds()).toEqual([id]);
    });
  });
});
