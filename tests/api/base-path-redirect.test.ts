// ベースパスの末尾に '/' を付けずに開いた GET を、'/' の在るパス(画面)へ移すこと(F-005 基準 13)。
// 本物のビルドは使わず、一時のディレクトリに置いた index.html を uiDir に渡す。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

const LOCAL_HOST = '127.0.0.1:8787';
const INDEX_HTML = '<!doctype html><title>Filetto</title><p>base-path-redirect-ui</p>';
const BASE_PATHS = ['/filetto', '/a/b'] as const;
const QUERIES = ['', '?q=1', '?q=%E8%A6%8B%E7%A9%8D+a%26b&tag=x&tag=y&empty=', '?next=//evil.example/&u=https%3A%2F%2Fevil.example%2F'] as const;

interface SendOptions {
  /** Host header */
  readonly host?: string;
  /** Host in the request URL (the absolute-form of the request line). Omitted: the same as the Host header */
  readonly urlHost?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

async function send(app: Hono, target: string, { host = LOCAL_HOST, urlHost = host, headers = {} }: SendOptions = {}): Promise<Response> {
  return await app.request(`http://${urlHost}${target}`, { method: 'GET', headers: { ...headers, host } });
}

/** The place where a browser that opened `http://<host><target>` goes. The response must be a redirect */
function destination(response: Response, target: string, host: string = LOCAL_HOST): URL {
  expect(response.status, target).toBeGreaterThanOrEqual(300);
  expect(response.status, target).toBeLessThan(400);
  const location = response.headers.get('location');
  expect(location, target).toMatch(/./);
  return new URL(location as string, `http://${host}${target}`);
}

async function expectUi(response: Response): Promise<void> {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type') ?? '').toMatch(/^text\/html\b/i);
  expect(await response.text()).toBe(INDEX_HTML);
}

describe('末尾に / の無いベースパスの GET', () => {
  let tempRoot: string;
  let uiDir: string;
  let source: SourceRoot;

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-redirect-'));
    const sourceDir = path.join(tempRoot, 'source');
    uiDir = path.join(tempRoot, 'ui');
    fs.mkdirSync(sourceDir);
    fs.mkdirSync(uiDir);
    fs.writeFileSync(path.join(uiDir, 'index.html'), INDEX_HTML);
    source = await openSourceRoot(sourceDir);
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe.each(BASE_PATHS)('ベースパス %s', (basePath) => {
    it.each(QUERIES)('F-005/AC-13 問い合わせの文字列 %j を保って、末尾に / の在るパスへ移し、移した先は画面', async (query) => {
      const app = createApp({ source, uiDir, basePath });

      const moved = destination(await send(app, `${basePath}${query}`), `${basePath}${query}`);

      expect(moved.href).toBe(`http://${LOCAL_HOST}${basePath}/${query}`);
      await expectUi(await send(app, `${moved.pathname}${moved.search}`));
    });

    it('F-005/AC-13 認可を有効にしていても、JWT なし・受理できない JWT のどちらでも、同じ転送になり、移した先は画面', async () => {
      const app = createApp({ source, uiDir, basePath, access: { open: async () => undefined, record: () => {} } });
      const reference = await send(createApp({ source, uiDir, basePath }), `${basePath}?q=1`);
      // The authorization is really on
      expect((await send(app, `${basePath}/api/files`)).status).toBe(401);

      for (const headers of [{}, { authorization: 'Bearer broken' }]) {
        const response = await send(app, `${basePath}?q=1`, { headers });
        expect(response.status).toBe(reference.status);
        expect(response.headers.get('location')).toBe(reference.headers.get('location'));
        const moved = destination(response, `${basePath}?q=1`);
        expect(moved.href).toBe(`http://${LOCAL_HOST}${basePath}/?q=1`);
        await expectUi(await send(app, `${moved.pathname}${moved.search}`, { headers }));
      }
    });

    it('F-005/AC-13 画面を渡さないときは 404 で、Location を返さない', async () => {
      const response = await send(createApp({ source, basePath }), basePath);

      expect(response.status).toBe(404);
      expect(response.headers.get('location')).toBeNull();
    });

    it('F-005/AC-13 許した名前の Host で開いたときは、その Host のまま移す', async () => {
      const app = createApp({ source, uiDir, basePath, allowedHosts: ['files.example'] });

      const moved = destination(await send(app, basePath, { host: 'files.example' }), basePath, 'files.example');

      expect(moved.href).toBe(`http://files.example${basePath}/`);
    });

    it('F-005/AC-13 転送のヘッダーや要求の行に、よそのホストを書かれても、そこへ移さない', async () => {
      const app = createApp({ source, uiDir, basePath });
      const attempts: SendOptions[] = [
        { headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https', forwarded: 'host=evil.example' } },
        { headers: { 'x-original-url': '//evil.example/', 'x-forwarded-prefix': '//evil.example' } },
        { urlHost: 'evil.example' },
      ];

      for (const attempt of attempts) {
        const moved = destination(await send(app, basePath, attempt), basePath);
        expect(moved.href, JSON.stringify(attempt)).toBe(`http://${LOCAL_HOST}${basePath}/`);
      }
    });

    it('F-005/AC-13 許していない Host からの要求は 403 で、Location を返さない', async () => {
      const response = await send(createApp({ source, uiDir, basePath }), basePath, { host: 'evil.example' });

      expect(response.status).toBe(403);
      expect(response.headers.get('location')).toBeNull();
    });

    it('F-005/AC-13 ベースパスでないパス(よそのホストに見えるものを含む)は、移さず 404', async () => {
      const app = createApp({ source, uiDir, basePath });

      for (const target of ['/', `${basePath}x`, `/x${basePath}`, '/a', `//evil.example${basePath}`, `/${basePath}`, `/\\evil.example${basePath}`]) {
        const response = await send(app, target);
        expect(response.status, target).toBe(404);
        expect(response.headers.get('location'), target).toBeNull();
      }
    });
  });

  it.each([{}, { basePath: '' }])('F-005/AC-13 ベースパスが空(%j)なら、GET / は、移さずに画面を返す', async (deps) => {
    const app = createApp({ source, uiDir, ...deps });

    for (const target of ['/', '/?q=1']) {
      const response = await send(app, target);
      expect(response.headers.get('location')).toBeNull();
      await expectUi(response);
    }
  });

  it('F-005/AC-13 ベースパスが空で、画面を渡さないとき、GET / は 404 のまま', async () => {
    const response = await send(createApp({ source }), '/');

    expect(response.status).toBe(404);
    expect(response.headers.get('location')).toBeNull();
  });
});
