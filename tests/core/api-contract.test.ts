import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

// render.mjs has no type declarations: import it through a URL and type the result here.
const RENDER_MODULE = new URL('../../tools/openapi/render.mjs', import.meta.url).href;
const { renderTypes } = (await import(/* @vite-ignore */ RENDER_MODULE)) as {
  renderTypes(document: unknown): Promise<string>;
};

type Json = Record<string, unknown>;

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CORE_DIR = path.join(REPO_ROOT, 'packages', 'core');
const CORE_PACKAGE_JSON = path.join(CORE_DIR, 'package.json');
const CORE_OPENAPI_JSON = path.join(CORE_DIR, 'openapi.json');
const CORE_API_TYPES = path.join(CORE_DIR, 'src', 'api-types.ts');
const ROOT_PACKAGE_JSON = path.join(REPO_ROOT, 'package.json');
const GENERATE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'openapi', 'generate.mjs');

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a text file with CRLF normalized to LF. */
function readText(file: string): string {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
}

function readJsonObject(file: string): Json {
  const value = readJson(file);
  expect(isObject(value)).toBe(true);
  return value as Json;
}

/** The field is absent, or an object without keys. */
function expectAbsentOrEmpty(manifest: Json, field: string): void {
  const value = manifest[field];
  if (value === undefined) {
    return;
  }
  expect(isObject(value), field).toBe(true);
  expect(Object.keys(value as Json), field).toEqual([]);
}

describe('コアのパッケージの置き場と契約(packages/core)', () => {
  let tempRoot: string;
  let sourceDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-'));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function makeApp(): Promise<Hono> {
    const source = await openSourceRoot(sourceDir);
    return createApp({ source });
  }

  /** The OpenAPI document the server returns (no basePath). */
  async function fetchServerDocument(app?: Hono): Promise<Json> {
    const target = app ?? (await makeApp());
    const response = await target.request('/api/openapi.json', { headers: { host: 'localhost' } });
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(isObject(body)).toBe(true);
    return body as Json;
  }

  describe('F-004/AC-1 コアのパッケージの定義', () => {
    it('F-004/AC-1 packages/core/package.json は name が @filetto/core、private が true、type が module', () => {
      const manifest = readJsonObject(CORE_PACKAGE_JSON);

      expect(manifest['name']).toBe('@filetto/core');
      expect(manifest['private']).toBe(true);
      expect(manifest['type']).toBe('module');
    });

    it.each([
      ['dependencies'],
      ['peerDependencies'],
      ['optionalDependencies'],
    ])('F-004/AC-1 packages/core/package.json の %s は、無いか、空のオブジェクト', (field) => {
      const manifest = readJsonObject(CORE_PACKAGE_JSON);

      expectAbsentOrEmpty(manifest, field);
    });
  });

  describe('F-004/AC-15 契約(OpenAPI の文書の写しと、生成した型)', () => {
    it('F-004/AC-15 packages/core/openapi.json の内容は、サーバーの GET /api/openapi.json の応答の本文と等しい', async () => {
      const served = await fetchServerDocument();

      const copy = readJson(CORE_OPENAPI_JSON);

      expect(copy).toEqual(served);
    });

    it('F-004/AC-15 packages/core/src/api-types.ts の本文は、サーバーの応答の文書から renderTypes が作る出力と一致する', async () => {
      const served = await fetchServerDocument();
      const expected = (await renderTypes(served)).replace(/\r\n/g, '\n');

      const actual = readText(CORE_API_TYPES);

      expect(actual).toBe(expected);
    });

    it('F-004/AC-15 packages/core/src/api-types.ts の本文は、packages/core/openapi.json から renderTypes が作る出力と一致する', async () => {
      const copy = readJson(CORE_OPENAPI_JSON);
      const expected = (await renderTypes(copy)).replace(/\r\n/g, '\n');

      const actual = readText(CORE_API_TYPES);

      expect(actual).toBe(expected);
    });

    it('F-004/AC-15 文書へ経路を 1 つ足すと、renderTypes の出力は packages/core/src/api-types.ts の本文と一致しない', async () => {
      const served = await fetchServerDocument();
      expect(isObject(served['paths'])).toBe(true);
      const changed: Json = {
        ...served,
        paths: {
          ...(served['paths'] as Json),
          '/api/extra': {
            get: {
              responses: {
                '200': { description: 'extra' },
              },
            },
          },
        },
      };
      const rendered = (await renderTypes(changed)).replace(/\r\n/g, '\n');

      const actual = readText(CORE_API_TYPES);

      expect(rendered).toContain('/api/extra');
      expect(rendered).not.toBe(actual);
    });

    it('F-004/AC-15 packages/core/src/api-types.ts は、listApiRoutes の各経路のパスを文字列として含む', async () => {
      const app = await makeApp();
      const routePaths = [...new Set(listApiRoutes(app).map((route) => route.path))];
      expect(routePaths.length).toBeGreaterThan(0);

      const actual = readText(CORE_API_TYPES);

      for (const routePath of routePaths) {
        expect(actual, routePath).toContain(`"${routePath}"`);
      }
    });

    it('F-004/AC-15 packages/core/src/api-types.ts は export interface paths と export interface components を含む', () => {
      const actual = readText(CORE_API_TYPES);

      expect(actual).toContain('export interface paths');
      expect(actual).toContain('export interface components');
    });

    it('F-004/AC-15 packages/core/src/api-types.ts の先頭の 5 行以内に @generated が在る', () => {
      const head = readText(CORE_API_TYPES).split('\n').slice(0, 5).join('\n');

      expect(head).toContain('@generated');
    });

    it('F-004/AC-15 直下の package.json の scripts の openapi:types は scripts/openapi/generate.mjs を含む', () => {
      const manifest = readJsonObject(ROOT_PACKAGE_JSON);
      expect(isObject(manifest['scripts'])).toBe(true);
      const script = (manifest['scripts'] as Json)['openapi:types'];

      expect(typeof script).toBe('string');
      expect(script as string).toContain('scripts/openapi/generate.mjs');
    });

    it('F-004/AC-15 scripts/openapi/generate.mjs が在る', () => {
      expect(fs.existsSync(GENERATE_SCRIPT)).toBe(true);
      expect(fs.statSync(GENERATE_SCRIPT).isFile()).toBe(true);
    });
  });

  describe('F-004/AC-1 生成した型のファイルは型だけ', () => {
    it('F-004/AC-1 packages/core/src/api-types.ts に、行頭が import で始まる行が無い', () => {
      const lines = readText(CORE_API_TYPES).split('\n');

      expect(lines.filter((line) => line.startsWith('import '))).toEqual([]);
    });

    it.each([
      ['document', /\bdocument\b/],
      ['window', /\bwindow\b/],
    ])('F-004/AC-1 packages/core/src/api-types.ts は %s という語を含まない', (_word, pattern) => {
      const actual = readText(CORE_API_TYPES);

      expect(pattern.test(actual)).toBe(false);
    });
  });
});
