// サーバーが、画面(参照実装)のまとめた静的なファイルを、ベースパスの直下で配ること(F-004 基準 22・27)。
// 本物のビルドは使わず、一時のディレクトリに置いた index.html と assets/ を uiDir に渡す。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

const LOCAL_HOST = '127.0.0.1:8787';
const INDEX_HTML = '<!doctype html><title>Filetto</title><script type="module" src="./assets/app.js"></script>';
const APP_JS = 'console.log("filetto-ui-app-js");\n';
const APP_CSS = 'body { margin: 0 } /* filetto-ui-app-css */\n';
const OUTSIDE_SECRET = 'outside-of-ui-dir-secret-zzq';
const OPENAPI = '/api/openapi.json';

/** Requests that point outside uiDir: [label, request path] */
const OUTSIDE_REQUESTS: ReadonlyArray<readonly [string, string]> = [
  ['/assets/..%2F..%2Fpackage.json', '/assets/..%2F..%2Fpackage.json'],
  ['/assets/%2e%2e/%2e%2e/package.json', '/assets/%2e%2e/%2e%2e/package.json'],
  ['/assets/..%2F..%2Fsecret.txt(外に実在するファイル)', '/assets/..%2F..%2Fsecret.txt'],
  ['/assets/%2e%2e/%2e%2e/secret.txt(外に実在するファイル)', '/assets/%2e%2e/%2e%2e/secret.txt'],
  ['/assets/%2e%2e%2f%2e%2e%2fsecret.txt(外に実在するファイル)', '/assets/%2e%2e%2f%2e%2e%2fsecret.txt'],
  ['/assets/..%5C..%5Csecret.txt(区切りが \\)', '/assets/..%5C..%5Csecret.txt'],
  ['/assets/../../secret.txt', '/assets/../../secret.txt'],
];

async function send(app: Hono, target: string, host: string = LOCAL_HOST): Promise<Response> {
  return await app.request(target, { method: 'GET', headers: { host } });
}

function csp(response: Response): string {
  return response.headers.get('content-security-policy') ?? '';
}

function contentType(response: Response): string {
  return (response.headers.get('content-type') ?? '').toLowerCase();
}

describe('画面(参照実装)のファイルの配信', () => {
  let tempRoot: string;
  let uiDir: string;
  let source: SourceRoot;

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-ui-'));
    const sourceDir = path.join(tempRoot, 'source');
    // uiDir is two levels below tempRoot, so that `assets/../..` lands on tempRoot/secret.txt
    uiDir = path.join(tempRoot, 'ui');
    fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'readme');
    fs.mkdirSync(path.join(uiDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(uiDir, 'index.html'), INDEX_HTML);
    fs.writeFileSync(path.join(uiDir, 'assets', 'app.js'), APP_JS);
    fs.writeFileSync(path.join(uiDir, 'assets', 'app.css'), APP_CSS);
    fs.writeFileSync(path.join(tempRoot, 'secret.txt'), OUTSIDE_SECRET);
    fs.writeFileSync(path.join(tempRoot, 'package.json'), JSON.stringify({ name: OUTSIDE_SECRET }));
    source = await openSourceRoot(sourceDir);
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('uiDir を渡したとき', () => {
    it("F-004/AC-27 GET / は 200 の text/html で、本文は index.html、Content-Security-Policy は frame-ancestors 'self' を含む", async () => {
      const app = createApp({ source, uiDir });

      const response = await send(app, '/');

      expect(response.status).toBe(200);
      expect(contentType(response)).toMatch(/^text\/html\b/);
      expect(csp(response)).toContain("frame-ancestors 'self'");
      expect(await response.text()).toBe(INDEX_HTML);
    });

    it('F-004/AC-27 GET /assets/app.js は 200 で、content-type は text/javascript で始まり、本文はそのファイル', async () => {
      const app = createApp({ source, uiDir });

      const response = await send(app, '/assets/app.js');

      expect(response.status).toBe(200);
      expect(contentType(response)).toMatch(/^text\/javascript\b/);
      expect(await response.text()).toBe(APP_JS);
    });

    it('F-004/AC-27 GET /assets/app.css は 200 で、content-type は text/css で始まり、本文はそのファイル', async () => {
      const app = createApp({ source, uiDir });

      const response = await send(app, '/assets/app.css');

      expect(response.status).toBe(200);
      expect(contentType(response)).toMatch(/^text\/css\b/);
      expect(await response.text()).toBe(APP_CSS);
    });

    it('F-004/AC-27 在ないファイル(GET /assets/missing.js)は 404', async () => {
      const app = createApp({ source, uiDir });

      const response = await send(app, '/assets/missing.js');

      expect(response.status).toBe(404);
    });

    it.each(OUTSIDE_REQUESTS)('F-004/AC-27 uiDir の外へ出る要求 %s は 404 で、外のファイルの中身を返さない', async (_label, target) => {
      const app = createApp({ source, uiDir });

      const response = await send(app, target);

      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(OUTSIDE_SECRET);
    });

    it.each(OUTSIDE_REQUESTS)('F-004/AC-27 ベースパス /x の下でも、uiDir の外へ出る要求 %s は 404 で、外のファイルの中身を返さない', async (_label, target) => {
      const app = createApp({ source, uiDir, basePath: '/x' });

      const response = await send(app, `/x${target}`);

      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(OUTSIDE_SECRET);
    });

    it('F-004/AC-27 許していない Host からの GET / は 403 で、index.html の本文を返さない', async () => {
      const app = createApp({ source, uiDir });

      const response = await send(app, '/', 'evil.example');

      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain('<title>Filetto</title>');
    });

    it('F-004/AC-27 許していない Host からの GET /assets/app.js は 403', async () => {
      const app = createApp({ source, uiDir });

      const response = await send(app, '/assets/app.js', 'evil.example');

      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain('filetto-ui-app-js');
    });

    it('F-004/AC-27 許していない Origin からの GET / は 403', async () => {
      const app = createApp({ source, uiDir });

      const response = await app.request('/', { method: 'GET', headers: { host: LOCAL_HOST, origin: 'https://evil.example' } });

      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain('<title>Filetto</title>');
    });

    it('F-004/AC-27 allowedHosts で許した Host からの GET / は 200', async () => {
      const app = createApp({ source, uiDir, allowedHosts: ['files.example'] });

      const response = await send(app, '/', 'files.example');

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(INDEX_HTML);
    });
  });

  describe('ベースパスがあるとき(basePath: /x)', () => {
    it("F-004/AC-27 GET /x/ は 200 の text/html で、本文は index.html、Content-Security-Policy は frame-ancestors 'self' を含む", async () => {
      const app = createApp({ source, uiDir, basePath: '/x' });

      const response = await send(app, '/x/');

      expect(response.status).toBe(200);
      expect(contentType(response)).toMatch(/^text\/html\b/);
      expect(csp(response)).toContain("frame-ancestors 'self'");
      expect(await response.text()).toBe(INDEX_HTML);
    });

    it('F-004/AC-27 GET / は 404 で、index.html の本文を返さない', async () => {
      const app = createApp({ source, uiDir, basePath: '/x' });

      const response = await send(app, '/');

      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('<title>Filetto</title>');
    });

    it('F-004/AC-27 GET /x/assets/app.js と GET /x/assets/app.css は 200 で、GET /assets/app.js は 404', async () => {
      const app = createApp({ source, uiDir, basePath: '/x' });

      const script = await send(app, '/x/assets/app.js');
      const style = await send(app, '/x/assets/app.css');
      const outsideBase = await send(app, '/assets/app.js');

      expect(script.status).toBe(200);
      expect(contentType(script)).toMatch(/^text\/javascript\b/);
      expect(await script.text()).toBe(APP_JS);
      expect(style.status).toBe(200);
      expect(contentType(style)).toMatch(/^text\/css\b/);
      expect(await style.text()).toBe(APP_CSS);
      expect(outsideBase.status).toBe(404);
    });

    it('F-004/AC-27 GET /x/assets/missing.js は 404', async () => {
      const app = createApp({ source, uiDir, basePath: '/x' });

      const response = await send(app, '/x/assets/missing.js');

      expect(response.status).toBe(404);
    });
  });

  describe('uiDir を渡さないとき', () => {
    it('F-004/AC-27 GET / は 404', async () => {
      const app = createApp({ source });

      const response = await send(app, '/');

      expect(response.status).toBe(404);
    });

    it('F-004/AC-27 GET /assets/app.js は 404', async () => {
      const app = createApp({ source });

      const response = await send(app, '/assets/app.js');

      expect(response.status).toBe(404);
    });

    it('F-004/AC-27 ベースパス /x があるとき、GET /x/ は 404', async () => {
      const app = createApp({ source, basePath: '/x' });

      const response = await send(app, '/x/');

      expect(response.status).toBe(404);
    });
  });

  describe('REST API の経路', () => {
    it.each([
      ['/api/health'],
      ['/api/files?path=.'],
      [OPENAPI],
    ])('F-004/AC-27 GET %s は、uiDir の有無に依らず同じ状態コード(200)と同じ content-type で応える', async (target) => {
      const without = await send(createApp({ source }), target);
      const withUi = await send(createApp({ source, uiDir }), target);

      expect(without.status).toBe(200);
      expect(withUi.status).toBe(200);
      expect(contentType(withUi)).toBe(contentType(without));
      expect(contentType(withUi)).toMatch(/^application\/json\b/);
    });

    it('F-004/AC-27 GET /api/files?path=. の本文は、uiDir の有無に依らず同じ', async () => {
      const without = await send(createApp({ source }), '/api/files?path=.');
      const withUi = await send(createApp({ source, uiDir }), '/api/files?path=.');

      expect(await withUi.json()).toEqual(await without.json());
    });

    it('F-004/AC-27 ベースパス /x があるとき、GET /x/api/health は uiDir を渡しても 200', async () => {
      const app = createApp({ source, uiDir, basePath: '/x' });

      const response = await send(app, '/x/api/health');

      expect(response.status).toBe(200);
      expect(contentType(response)).toMatch(/^application\/json\b/);
    });

    it('F-004/AC-27 GET /api/openapi.json の文書の経路の一覧は、uiDir を渡しても変わらない', async () => {
      const without = (await (await send(createApp({ source }), OPENAPI)).json()) as { paths?: Record<string, Record<string, unknown>> };
      const withUi = (await (await send(createApp({ source, uiDir }), OPENAPI)).json()) as { paths?: Record<string, Record<string, unknown>> };
      const operations = (doc: { paths?: Record<string, Record<string, unknown>> }): string[] =>
        Object.entries(doc.paths ?? {})
          .flatMap(([route, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${route}`))
          .sort();

      expect(operations(without).length).toBeGreaterThan(0);
      expect(operations(withUi)).toEqual(operations(without));
    });
  });

  describe('index.html の本文', () => {
    it.each([
      ['', '/'],
      ['/x', '/x/'],
      ['/deep/base', '/deep/base/'],
    ])('F-004/AC-22 ベースパス %j の下の GET %s の本文は、index.html のバイト列と同じ(サーバーは本文を書き換えない)', async (basePath, target) => {
      const app = createApp({ source, uiDir, basePath });

      const response = await send(app, target);

      expect(response.status).toBe(200);
      const body = Buffer.from(await response.arrayBuffer());
      expect(body.equals(fs.readFileSync(path.join(uiDir, 'index.html')))).toBe(true);
    });

    it('F-004/AC-22 要求の Host が違っても(127.0.0.1・localhost・allowedHosts の名前)、本文は同じ', async () => {
      const app = createApp({ source, uiDir, allowedHosts: ['files.example'] });

      const bodies = [
        await (await send(app, '/', '127.0.0.1:8787')).text(),
        await (await send(app, '/', 'localhost:3000')).text(),
        await (await send(app, '/', 'files.example')).text(),
      ];

      expect(bodies).toEqual([INDEX_HTML, INDEX_HTML, INDEX_HTML]);
    });
  });
});
