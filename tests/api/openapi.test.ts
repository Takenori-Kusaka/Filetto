import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

const LOCAL_HOST = '127.0.0.1:8787';
const OPENAPI = '/api/openapi.json';

type Json = Record<string, unknown>;

interface RequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly host?: string;
}

interface AppOptions {
  readonly allowedOrigins?: readonly string[];
  readonly allowedHosts?: readonly string[];
  readonly basePath?: string;
}

async function send(app: Hono, target: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  headers['host'] = options.host ?? LOCAL_HOST;
  return await app.request(target, { method: options.method ?? 'GET', headers });
}

function filesUrl(relativePath: string, prefix = ''): string {
  return `${prefix}/api/files?path=${encodeURIComponent(relativePath)}`;
}

/** The response must be an error of the promised shape; returns the raw body text. */
async function expectError(response: Response, status: number, code: string): Promise<string> {
  expect(response.status).toBe(status);
  const text = await response.text();
  const body = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
  expect(typeof body.error).toBe('object');
  expect(body.error).not.toBeNull();
  expect(body.error?.code).toBe(code);
  expect(typeof body.error?.message).toBe('string');
  return text;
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

async function fetchDocument(app: Hono, target = OPENAPI): Promise<Json> {
  const response = await send(app, target);
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  expect(isObject(body)).toBe(true);
  return body as Json;
}

function routeKeys(app: Hono): string[] {
  return listApiRoutes(app)
    .map((route) => `${route.method} ${route.path}`)
    .sort();
}

describe('OpenAPI の文書・入力の検査・ベースパス・Origin の検査(createApp)', () => {
  let tempRoot: string;
  let sourceDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-'));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'outside'));
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'guide.md'), '# guide\n');
    fs.writeFileSync(path.join(tempRoot, 'outside', 'x'), 'outside');
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function makeApp(options: AppOptions = {}): Promise<Hono> {
    const source = await openSourceRoot(sourceDir);
    return createApp({ source, ...options });
  }

  describe('F-004/AC-14 OpenAPI の文書', () => {
    it('F-004/AC-14 GET /api/openapi.json は 200 の JSON で、openapi は 3.1 系、info.title は Filetto、info.version は空でない', async () => {
      const app = await makeApp();

      const response = await send(app, OPENAPI);

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type') ?? '').toContain('application/json');
      const body: unknown = await response.json();
      expect(isObject(body)).toBe(true);
      const document = body as Json;
      expect(typeof document['openapi']).toBe('string');
      expect((document['openapi'] as string).startsWith('3.1')).toBe(true);
      expect(isObject(document['info'])).toBe(true);
      const info = document['info'] as Json;
      expect(info['title']).toBe('Filetto');
      expect(typeof info['version']).toBe('string');
      expect((info['version'] as string).length).toBeGreaterThan(0);
    });

    it('F-004/AC-14 paths のキーの集合は listApiRoutes の path の集合と過不足なく一致し、各経路の method のキーがある', async () => {
      const app = await makeApp();
      const routes = listApiRoutes(app);

      const document = await fetchDocument(app);

      expect(isObject(document['paths'])).toBe(true);
      const paths = document['paths'] as Json;
      const routePaths = [...new Set(routes.map((route) => route.path))].sort();
      expect(Object.keys(paths).sort()).toEqual(routePaths);
      expect(routePaths).toEqual(expect.arrayContaining(['/api/health', '/api/files', OPENAPI]));
      for (const route of routes) {
        expect(isObject(paths[route.path])).toBe(true);
        expect(Object.keys(paths[route.path] as Json)).toContain(route.method.toLowerCase());
      }
    });

    it('F-004/AC-14 listApiRoutes の各経路は、その method で要求すると 404 にならない', async () => {
      const app = await makeApp();
      const routes = listApiRoutes(app);
      expect(routes.length).toBeGreaterThan(0);

      for (const route of routes) {
        const response = await send(app, route.path, { method: route.method });
        expect(response.status, `${route.method} ${route.path}`).not.toBe(404);
      }
    });

    it('F-004/AC-14 /api/files の GET は、クエリの path と、200・400・404 の応答を持ち、400・404 のスキーマは error.code と error.message を持つ', async () => {
      const app = await makeApp();

      const document = await fetchDocument(app);

      const operation = deref(document, deref(document, (document['paths'] as Json)['/api/files'])['get']);
      expect(Array.isArray(operation['parameters'])).toBe(true);
      const parameters = (operation['parameters'] as unknown[]).map((parameter) => deref(document, parameter));
      expect(parameters.some((parameter) => parameter['in'] === 'query' && parameter['name'] === 'path')).toBe(true);

      expect(isObject(operation['responses'])).toBe(true);
      const responses = operation['responses'] as Json;
      expect(Object.keys(responses)).toEqual(expect.arrayContaining(['200', '400', '404']));

      for (const status of ['400', '404']) {
        const response = deref(document, responses[status]);
        expect(isObject(response['content']), status).toBe(true);
        const media = (response['content'] as Json)['application/json'];
        expect(isObject(media), status).toBe(true);
        const schema = deref(document, (media as Json)['schema']);
        expect(isObject(schema['properties']), status).toBe(true);
        expect(Object.keys(schema['properties'] as Json), status).toContain('error');
        const error = deref(document, (schema['properties'] as Json)['error']);
        expect(isObject(error['properties']), status).toBe(true);
        expect(Object.keys(error['properties'] as Json), status).toEqual(
          expect.arrayContaining(['code', 'message']),
        );
      }
    });

    it('F-004/AC-14 /api/openapi.json にも Host と Origin の検査が掛かる', async () => {
      const app = await makeApp();

      await expectError(await send(app, OPENAPI, { host: 'evil.example' }), 403, 'forbidden-host');
      await expectError(
        await send(app, OPENAPI, { headers: { origin: 'https://evil.example' } }),
        403,
        'forbidden-origin',
      );
    });
  });

  describe('F-004/AC-16 入力が定義に合わない', () => {
    const FIRST = 'zzq-secret-1';
    const SECOND = 'zzq-secret-2';

    it('F-004/AC-16 同じクエリの名前 path を 2 回渡すと 400(invalid-request)で、message は項目の名前 path を含む', async () => {
      const app = await makeApp();

      const response = await send(app, '/api/files?path=a&path=b');

      const text = await expectError(response, 400, 'invalid-request');
      const body = JSON.parse(text) as { error: { message: string } };
      expect(body.error.message).toContain('path');
    });

    it('F-004/AC-16 400(invalid-request)の message と本文は、受け取った値を含まない', async () => {
      const app = await makeApp();

      const response = await send(app, `/api/files?path=${FIRST}&path=${SECOND}`);

      const text = await expectError(response, 400, 'invalid-request');
      const body = JSON.parse(text) as { error: { message: string } };
      expect(body.error.message).toContain('path');
      for (const value of [FIRST, SECOND]) {
        expect(body.error.message).not.toContain(value);
        expect(text).not.toContain(value);
      }
    });

    it('F-004/AC-16 原本の外を指すパスは今までどおり 400(outside-root)で、invalid-request ではない', async () => {
      const app = await makeApp();

      const text = await expectError(await send(app, filesUrl('../x')), 400, 'outside-root');

      expect(text).not.toContain('invalid-request');
    });

    it('F-004/AC-16 無いパスは今までどおり 404', async () => {
      const app = await makeApp();

      const response = await send(app, filesUrl('nope'));

      expect(response.status).toBe(404);
    });
  });

  describe('F-004/AC-17 ベースパス', () => {
    it.each([
      ['/filetto'],
      ['/a/b'],
    ])('F-004/AC-17 ベースパス %s の下で health・files・openapi.json が応える', async (basePath) => {
      const app = await makeApp({ basePath });

      const health = await send(app, `${basePath}/api/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: 'ok' });

      const files = await send(app, filesUrl('docs', basePath));
      expect(files.status).toBe(200);
      const body = (await files.json()) as { path: string; entries: Array<{ name: string; path: string }> };
      expect(body.path).toBe('docs');
      expect(body.entries.map((entry) => entry.path)).toEqual(['docs/guide.md']);

      const openapi = await send(app, `${basePath}${OPENAPI}`);
      expect(openapi.status).toBe(200);
    });

    it.each([
      ['/api/health'],
      ['/'],
      ['/other/api/health'],
      ['/filettox/api/health'],
      ['/filett/api/health'],
    ])('F-004/AC-17 ベースパス /filetto の外の %s は 404(not-found)', async (target) => {
      const app = await makeApp({ basePath: '/filetto' });

      await expectError(await send(app, target), 404, 'not-found');
    });

    it.each([
      ['/a/api/health'],
      ['/api/health'],
      ['/'],
      ['/other/api/health'],
      ['/a/bx/api/health'],
    ])('F-004/AC-17 入れ子のベースパス /a/b の外の %s は 404(not-found)', async (target) => {
      const app = await makeApp({ basePath: '/a/b' });

      await expectError(await send(app, target), 404, 'not-found');
    });

    it('F-004/AC-17 ベースパスを設定すると、文書の paths はベースパスを含まず、servers[0].url がベースパスに等しい', async () => {
      const app = await makeApp({ basePath: '/filetto' });

      const document = await fetchDocument(app, `/filetto${OPENAPI}`);

      const keys = Object.keys(document['paths'] as Json);
      expect(keys).toEqual(expect.arrayContaining(['/api/health', '/api/files', OPENAPI]));
      for (const key of keys) {
        expect(key.startsWith('/filetto')).toBe(false);
      }
      expect(Array.isArray(document['servers'])).toBe(true);
      expect(((document['servers'] as unknown[])[0] as Json)['url']).toBe('/filetto');
    });

    it.each([
      ['省略', {}],
      ["''", { basePath: '' }],
    ] as ReadonlyArray<readonly [string, AppOptions]>)(
      'F-004/AC-17 ベースパスを設定していないとき(%s)は servers[0].url が /',
      async (_label, options) => {
        const app = await makeApp(options);

        const document = await fetchDocument(app);

        expect(Array.isArray(document['servers'])).toBe(true);
        expect(((document['servers'] as unknown[])[0] as Json)['url']).toBe('/');
      },
    );

    it('F-004/AC-17 listApiRoutes は、ベースパスの有無に依らず同じ一覧(ベースパスを除いたパス)を返す', async () => {
      const plain = routeKeys(await makeApp());

      expect(plain.length).toBeGreaterThan(0);
      expect(routeKeys(await makeApp({ basePath: '' }))).toEqual(plain);
      expect(routeKeys(await makeApp({ basePath: '/filetto' }))).toEqual(plain);
      expect(routeKeys(await makeApp({ basePath: '/a/b' }))).toEqual(plain);
      const paths = listApiRoutes(await makeApp({ basePath: '/filetto' })).map((route) => route.path);
      expect(paths).toEqual(expect.arrayContaining(['/api/health', '/api/files', OPENAPI]));
    });

    it('F-004/AC-17 ベースパスの下でも Host と Origin の検査が掛かる', async () => {
      const app = await makeApp({ basePath: '/filetto' });

      for (const target of ['/filetto/api/health', filesUrl('docs', '/filetto'), `/filetto${OPENAPI}`]) {
        await expectError(await send(app, target, { host: 'evil.example' }), 403, 'forbidden-host');
        await expectError(
          await send(app, target, { headers: { origin: 'https://evil.example' } }),
          403,
          'forbidden-origin',
        );
      }
    });

    it.each([
      ['/api/health'],
      ['/'],
      ['/other/api/health'],
    ])('F-004/AC-17 ベースパスの外の %s でも、Host が許可されていなければ 404 ではなく 403(forbidden-host)', async (target) => {
      const app = await makeApp({ basePath: '/filetto' });

      await expectError(await send(app, target, { host: 'evil.example' }), 403, 'forbidden-host');
    });

    it.each([
      ['省略', {}],
      ["''", { basePath: '' }],
    ] as ReadonlyArray<readonly [string, AppOptions]>)(
      'F-004/AC-17 basePath が %s のときは、今までどおり /api/health が 200',
      async (_label, options) => {
        const app = await makeApp(options);

        const response = await send(app, '/api/health');

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ status: 'ok' });
      },
    );
  });

  describe('F-004/AC-20 Origin の検査', () => {
    const TARGETS: readonly string[] = ['/api/health', '/api/files', OPENAPI];

    it.each([
      ['http://localhost:5173'],
      ['http://127.0.0.1:3000'],
      ['http://[::1]:8080'],
    ])('F-004/AC-20 Origin が %s なら 3 つの経路とも 200 で、Access-Control-Allow-Origin がその Origin に等しい', async (origin) => {
      const app = await makeApp();

      for (const target of TARGETS) {
        const response = await send(app, target, { headers: { origin } });
        expect(response.status, target).toBe(200);
        expect(response.headers.get('access-control-allow-origin'), target).toBe(origin);
      }
    });

    it.each([
      ['https://app.example.com'],
      ['https://localhost.evil.example'],
      ['http://localhost.evil.example:5173'],
      ['null'],
    ])('F-004/AC-20 許していない Origin(%s)は 3 つの経路とも 403(forbidden-origin)で、Access-Control-Allow-Origin が無い', async (origin) => {
      const app = await makeApp();

      for (const target of TARGETS) {
        const response = await send(app, target, { headers: { origin } });
        await expectError(response, 403, 'forbidden-origin');
        expect(response.headers.get('access-control-allow-origin'), target).toBeNull();
      }
    });

    it.each([
      ['ベースパスなし', ''],
      ['ベースパス /filetto', '/filetto'],
    ])('F-004/AC-20 allowedOrigins に挙げた Origin は 200 で Access-Control-Allow-Origin が付き、別の Origin は 403 のまま: %s', async (_label, basePath) => {
      const allowed = 'https://app.example.com';
      const app = await makeApp({
        allowedOrigins: [allowed],
        ...(basePath === '' ? {} : { basePath }),
      });

      for (const target of TARGETS) {
        const ok = await send(app, `${basePath}${target}`, { headers: { origin: allowed } });
        expect(ok.status, target).toBe(200);
        expect(ok.headers.get('access-control-allow-origin'), target).toBe(allowed);

        const other = await send(app, `${basePath}${target}`, {
          headers: { origin: 'https://other.example.com' },
        });
        await expectError(other, 403, 'forbidden-origin');
        expect(other.headers.get('access-control-allow-origin'), target).toBeNull();
      }
    });
  });
});
