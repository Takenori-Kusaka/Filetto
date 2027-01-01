import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import type { ExtractionResult } from '../../src/extract/index.js';
import type { IngestionParts } from '../../src/ingest/index.js';
import { start } from '../../src/server/index.js';
import type { Running, StartOptions } from '../../src/server/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

type Json = Record<string, unknown>;

/** Modification time of files that were finished long before the scan */
const OLD = new Date('2026-01-02T03:04:05.000Z');
/** Upper limit of every wait. Reached only when the test fails */
const WAIT = { timeout: 8000, interval: 10 };
/** No second scan happens while a test runs */
const LONG_SCAN_MS = 3_600_000;

interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

interface SearchBody {
  readonly preparing: boolean;
  readonly pending: number;
  readonly failed: number;
  readonly unprocessed: readonly { readonly path: string; readonly reason: string }[];
}

async function json<T = Json>(response: Response): Promise<T> {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as T;
}

async function expectError(response: Response, status: number, code: string): Promise<Json> {
  const body = (await response.json()) as { error?: Json };
  expect({ status: response.status, code: body.error?.['code'] }).toEqual({ status, code });
  expect(typeof body.error?.['message']).toBe('string');
  return body;
}

describe('準備の状態の REST API', () => {
  let tempRoot: string;
  let sourceDir: string;
  let running: Running | undefined;
  /** The scan starts after the model is prepared, so this holds the first scan */
  let model: Gate;
  /** Holds the extraction of the documents whose content starts with 'hold' */
  let held: Gate;
  let extracting: string[];

  function put(relativePath: string, content: string): void {
    const target = path.join(sourceDir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.utimesSync(target, OLD, OLD);
  }

  /** The content decides the result: 'fail:<reason> ...', 'unsupported ...', 'unreadable ...' and 'hold ...'. */
  const parts: IngestionParts = {
    openExtractor: () => ({
      versions: { extractor: 'fake 1' },
      extract: async ({ name, content }): Promise<ExtractionResult> => {
        const text = name.endsWith('.png') ? 'ocr' : Buffer.from(content).toString('utf8');
        extracting.push(text);
        if (text.startsWith('hold')) await held.opened;
        if (text.startsWith('unsupported')) return { status: 'unsupported' };
        const reason = /^fail:(timeout|crashed|error|empty)/.exec(text)?.[1] as 'timeout' | 'crashed' | 'error' | 'empty' | undefined;
        if (reason !== undefined) return { status: 'failed', reason, message: 'failed on purpose', durationMs: 1 };
        return { status: text.startsWith('unreadable') ? 'unreadable' : 'ok', segments: [{ text, position: { kind: 'order', index: 1 } }], usedOcr: false, durationMs: 1 };
      },
      close: async () => undefined,
    }),
    ensureModelFiles: async () => {
      await model.opened;
      return { status: 'unavailable', message: 'no model in this test' };
    },
    openTokenizer: async () => ({ versions: { tokenizer: 'words 1' }, tokens: (text) => text.split(/\s+/).filter((word) => word !== '') }),
  };

  async function boot(ingestion: NonNullable<StartOptions['ingestion']> = { parts, scanIntervalMs: LONG_SCAN_MS }): Promise<Running> {
    const stderr: string[] = [];
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: sourceDir,
        FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
        FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
        FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
      },
      stderr: { write: (text: string) => stderr.push(text) },
      listen: false,
      ingestion,
    });
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
    running = result.running;
    return running;
  }

  const get = async (server: Running, target: string): Promise<Response> => await server.handle(new Request(`http://localhost${target}`));
  const filesUrl = (query: Readonly<Record<string, string>>): string => `/api/files?${new URLSearchParams(query).toString()}`;
  const entriesOf = async (server: Running, query: Readonly<Record<string, string>>): Promise<Json[]> => (await json<{ entries: Json[] }>(await get(server, filesUrl(query)))).entries;
  const search = async (server: Running): Promise<SearchBody> => await json<SearchBody>(await get(server, '/api/search?q=apple'));
  const readiness = async (server: Running): Promise<Json> => await json(await get(server, '/api/readiness'));

  /** path → the keys that the option adds. A missing key stays missing. */
  const statesOf = (entries: readonly Json[]): Json =>
    Object.fromEntries(entries.map((entry) => [entry['path'], Object.fromEntries(Object.entries(entry).filter(([key]) => key.startsWith('readiness')))]));

  const expectSameAsSearch = async (server: Running, expected: Json): Promise<void> => {
    expect(await readiness(server)).toEqual(expected);
    const { preparing, pending, failed } = await search(server);
    expect({ preparing, pending, failed }).toEqual(expected);
  };

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-readiness-api-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(sourceDir);
    running = undefined;
    model = gate();
    model.open();
    held = gate();
    extracting = [];
  });

  afterEach(async () => {
    model.open();
    held.open();
    await running?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('GET /api/files の include=readiness', () => {
    it('F-007/AC-3 ファイルごとに ready・pending・failed。理由は failed だけが持ち、フォルダーはどちらのキーも持たない', async () => {
      put('dir/inner.txt', 'apple inner');
      put('ok.txt', 'apple');
      put('partly.txt', 'unreadable apple');
      put('timeout.txt', 'fail:timeout');
      put('crashed.txt', 'fail:crashed');
      put('error.txt', 'fail:error');
      put('empty.txt', 'fail:empty');
      put('other.bin', 'unsupported');
      // Read last, so that the others are finished when it is held
      put('z-reading.txt', 'hold one');
      put('z-waiting.txt', 'apple in the queue');
      const server = await boot();
      await vi.waitFor(() => expect(extracting).toContain('hold one'), WAIT);
      put('unknown.txt', 'apple, put by another application');

      expect(statesOf(await entriesOf(server, { path: '', include: 'readiness' }))).toEqual({
        dir: {},
        'ok.txt': { readiness: 'ready' },
        'partly.txt': { readiness: 'ready' },
        'timeout.txt': { readiness: 'failed', readinessReason: 'timeout' },
        'crashed.txt': { readiness: 'failed', readinessReason: 'crashed' },
        'error.txt': { readiness: 'failed', readinessReason: 'error' },
        'empty.txt': { readiness: 'failed', readinessReason: 'empty' },
        'other.bin': { readiness: 'failed', readinessReason: 'unsupported' },
        'z-reading.txt': { readiness: 'pending' },
        'z-waiting.txt': { readiness: 'pending' },
        'unknown.txt': { readiness: 'pending' },
      });
      expect(statesOf(await entriesOf(server, { path: 'dir', include: 'readiness' }))).toEqual({ 'dir/inner.txt': { readiness: 'ready' } });

      held.open();
      await server.ingestion?.settled();
      expect(statesOf(await entriesOf(server, { path: '', include: 'readiness' }))).toMatchObject({
        'z-reading.txt': { readiness: 'ready' },
        'z-waiting.txt': { readiness: 'ready' },
        'unknown.txt': { readiness: 'pending' },
      });
    });

    it('F-007/AC-3 最初の走査の前は、どのファイルも pending', async () => {
      put('a.txt', 'apple');
      put('dir/b.txt', 'apple');
      model = gate();
      const server = await boot();

      expect(statesOf(await entriesOf(server, { include: 'readiness' }))).toEqual({ 'a.txt': { readiness: 'pending' }, dir: {} });
    });

    it('F-007/AC-3 include が無ければ、項目のキーはいままでどおり。付けても、ほかの項目は同じ', async () => {
      put('a.txt', 'apple');
      put('bad.txt', 'fail:error');
      put('dir/b.txt', 'apple');
      const server = await boot();
      await server.ingestion?.settled();

      const plain = await json<{ entries: Json[] }>(await get(server, '/api/files'));
      expect(Object.keys(plain).sort()).toEqual(['entries', 'path']);
      expect(plain.entries).toHaveLength(3);
      for (const entry of plain.entries) {
        expect(Object.keys(entry).sort()).toEqual([...(entry['kind'] === 'file' ? ['id'] : []), 'kind', 'modifiedAt', 'name', 'path', 'size']);
      }

      const included = await json<{ entries: Json[] }>(await get(server, filesUrl({ include: 'readiness' })));
      const withoutStates = included.entries.map(({ readiness: _readiness, readinessReason: _reason, ...rest }) => rest);
      expect({ ...included, entries: withoutStates }).toEqual(plain);
      expect(included.entries.filter((entry) => 'readiness' in entry)).toHaveLength(2);
    });

    it.each(['', 'Readiness', 'id', 'readiness,id', ' readiness'])('F-007/AC-3 include が readiness 以外(%j)なら 400(invalid-request)', async (include) => {
      const server = await boot();

      await expectError(await get(server, filesUrl({ path: '', include })), 400, 'invalid-request');
    });

    it('F-007/AC-3 取り込みを使えない構成では、include を付けても 200 で、readiness のキーは無い', async () => {
      put('a.txt', 'apple');
      const server = await boot(false);

      const included = await entriesOf(server, { include: 'readiness' });
      expect(included).toHaveLength(1);
      expect(included).toEqual(await entriesOf(server, {}));
      expect(statesOf(included)).toEqual({ 'a.txt': {} });

      const app = createApp({ source: await openSourceRoot(sourceDir) });
      const response = await app.request(filesUrl({ include: 'readiness' }), { headers: { host: 'localhost' } });
      expect(statesOf((await json<{ entries: Json[] }>(response)).entries)).toEqual({ 'a.txt': {} });
    });
  });

  describe('GET /api/readiness', () => {
    it('F-007/AC-4 preparing・pending・failed は、検索の応答の同じ項目と同じ値。対象外の形式は failed に入らない', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'fail:timeout');
      put('c.txt', 'fail:empty');
      put('d.bin', 'unsupported');
      put('y.txt', 'hold');
      put('z.txt', 'apple in the queue');
      model = gate();
      const server = await boot();
      await expectSameAsSearch(server, { preparing: true, pending: 0, failed: 0 });

      model.open();
      await vi.waitFor(() => expect(extracting).toContain('hold'), WAIT);
      // Not scanned yet, so it is not counted
      put('unknown.txt', 'apple, put by another application');
      await expectSameAsSearch(server, { preparing: false, pending: 2, failed: 2 });

      held.open();
      await server.ingestion?.settled();
      await expectSameAsSearch(server, { preparing: false, pending: 0, failed: 2 });
    });

    it('F-007/AC-4 取り込みを使えない構成では、検索と同じ 503 と誤りのコード', async () => {
      const server = await boot(false);

      await expectError(await get(server, '/api/search?q=apple'), 503, 'search-unavailable');
      await expectError(await get(server, '/api/readiness'), 503, 'search-unavailable');
    });
  });

  describe('OpenAPI', () => {
    interface Operation {
      readonly parameters?: readonly { readonly name: string; readonly in: string; readonly required?: boolean }[];
      readonly responses: Readonly<Record<string, { readonly content?: Record<string, { schema: Json }> }>>;
    }
    interface Document {
      readonly paths: Readonly<Record<string, { readonly get?: Operation }>>;
      readonly components: { readonly schemas: Readonly<Record<string, { properties?: Json; required?: string[] }>> };
    }
    let document: Document;
    let routes: string[];

    beforeEach(async () => {
      const app = createApp({ source: await openSourceRoot(sourceDir) });
      document = await json<Document>(await app.request('/api/openapi.json', { headers: { host: 'localhost' } }));
      routes = listApiRoutes(app).map(({ method, path: target }) => `${method} ${target}`);
    });

    it('F-007/AC-4 GET /api/readiness が、3 つの必須の項目と 503 とともに載る', () => {
      const operation = document.paths['/api/readiness']?.get;
      expect(routes).toContain('GET /api/readiness');
      expect(Object.keys(operation?.responses ?? {})).toEqual(expect.arrayContaining(['200', '503']));

      const schema = operation?.responses['200']?.content?.['application/json']?.schema ?? {};
      const name = typeof schema['$ref'] === 'string' ? schema['$ref'].split('/').at(-1) : undefined;
      const resolved = (name === undefined ? schema : document.components.schemas[name]) as { properties?: Json; required?: string[] } | undefined;
      expect(Object.keys(resolved?.properties ?? {}).sort()).toEqual(['failed', 'pending', 'preparing']);
      expect([...(resolved?.required ?? [])].sort()).toEqual(['failed', 'pending', 'preparing']);
      expect(resolved?.properties?.['preparing']).toMatchObject({ type: 'boolean' });
    });

    it('F-007/AC-3 GET /api/files に必須でない include が、Entry に必須でない readiness と readinessReason が載る', () => {
      const parameter = document.paths['/api/files']?.get?.parameters?.find((candidate) => candidate.name === 'include');
      expect(parameter).toMatchObject({ in: 'query' });
      expect(parameter?.required ?? false).toBe(false);

      const entry = document.components.schemas['Entry'];
      const state = entry?.properties?.['readiness'] as { enum?: string[] } | undefined;
      expect([...(state?.enum ?? [])].sort()).toEqual(['failed', 'pending', 'ready']);
      expect(entry?.properties?.['readinessReason']).toMatchObject({ type: 'string' });
      expect(entry?.required).not.toContain('readiness');
      expect(entry?.required).not.toContain('readinessReason');
    });
  });
});
