import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentHashOf } from '../../src/derived/index.js';
import type { ExtractionResult } from '../../src/extract/index.js';
import { start } from '../../src/server/index.js';
import type { Running, StartOptions } from '../../src/server/index.js';

// Every start opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Modification times of files that were finished long before the scan */
const OLD = new Date('2026-01-02T03:04:05.000Z');
/** Upper limit of every wait. Reached only when the test fails */
const WAIT = { timeout: 8000, interval: 10 };
const HOUR = 3_600_000;

type Json = Record<string, unknown>;

/** A temporary source directory, a fake extractor and the app without a port. */
class Rig {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-f003-')));
  readonly sourceDir = path.join(this.root, 'source');
  readonly lorePath = path.join(this.root, 'lore');
  readonly stderr: string[] = [];
  private readonly runnings: Running[] = [];
  private readonly results = new Map<string, () => Promise<ExtractionResult>>();

  constructor() {
    fs.mkdirSync(this.sourceDir);
  }

  put(relativePath: string, content: string, modifiedAt = OLD): void {
    const target = path.join(this.sourceDir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.utimesSync(target, modifiedAt, modifiedAt);
  }

  /** What the extractor returns for this content. Without it, the content as one part. */
  extracts(content: string, result: ExtractionResult | (() => Promise<ExtractionResult>)): void {
    this.results.set(contentHashOf(Buffer.from(content)), typeof result === 'function' ? result : async () => result);
  }

  /** Starts, and waits until the files that are present have been processed. */
  async run(env: Readonly<Record<string, string>> = {}, scanIntervalMs = HOUR, overrides: Partial<StartOptions> = {}): Promise<Running> {
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: this.sourceDir,
        FILETTO_LORE_PATH: this.lorePath,
        FILETTO_TRASH_PATH: path.join(this.root, 'trash'),
        FILETTO_DERIVED_PATH: path.join(this.root, 'derived'),
        ...env,
      },
      stderr: { write: (text: string) => this.stderr.push(text) },
      listen: false,
      ingestion: {
        scanIntervalMs,
        parts: {
          openExtractor: () => ({
            versions: { extractor: 'fake 1' },
            extract: async ({ content }) => {
              const known = this.results.get(contentHashOf(content));
              if (known !== undefined) return await known();
              return { status: 'ok', segments: [{ text: Buffer.from(content).toString('utf8'), position: null }], usedOcr: false, durationMs: 1 };
            },
            close: async () => undefined,
          }),
          ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
          openTokenizer: async () => ({
            versions: { tokenizer: 'words 1' },
            tokens: (text) => {
              return text
                .toLowerCase()
                .split(/[^\p{L}\p{N}]+/u)
                .filter((word) => word !== '');
            },
          }),
        },
      },
      ...overrides,
    });
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${this.stderr.join('')}`);
    this.runnings.push(result.running);
    await result.running.ingestion?.settled();
    return result.running;
  }

  async dispose(): Promise<void> {
    for (const running of this.runnings) {
      try {
        await running.close();
      } catch {
        // cleanup only
      }
    }
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function send(running: Running, target: string, method = 'GET', body?: unknown): Promise<Response> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    init.body = JSON.stringify(body);
  }
  return await running.handle(new Request(`http://localhost${target}`, init));
}

async function okJson<T>(response: Response): Promise<T> {
  const body = await response.text();
  expect(response.status, body).toBe(200);
  return JSON.parse(body) as T;
}

interface UseRow {
  readonly seq: number;
  readonly at: string;
  readonly kind: string;
  readonly via: string;
  readonly file_key: string | null;
}

interface SearchBody {
  readonly hits: readonly { readonly text: string; readonly revision: string; readonly files: readonly { readonly id: string; readonly path: string }[] }[];
}

/** kind, via and file_key of a row */
type Use = readonly [kind: string, via: string, fileKey: string | null];

/** Runs `use` on a second connection to the ledger. */
function withLedger<T>(rig: Rig, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path.join(rig.lorePath, 'filetto.db'), { timeout: 5000 });
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const rowsOf = (rig: Rig): UseRow[] => withLedger(rig, (db) => db.prepare('SELECT * FROM document_uses ORDER BY seq').all() as unknown as UseRow[]);

const searchPath = (query: string, limit = 10): string => `/api/search?q=${encodeURIComponent(query)}&limit=${limit}`;
const documentPath = (id: string, rest: string): string => `/api/documents/${encodeURIComponent(id)}/${rest}`;
const search = async (running: Running, query: string, limit?: number): Promise<SearchBody> => await okJson<SearchBody>(await send(running, searchPath(query, limit)));

async function callTool(running: Running, name: string, args: Json): Promise<{ isError?: boolean; structuredContent?: Json }> {
  const body = await okJson<{ result?: { isError?: boolean; structuredContent?: Json } }>(
    await send(running, '/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  );
  if (body.result === undefined) throw new Error(`${name} must return a result: ${JSON.stringify(body)}`);
  return body.result;
}

async function view(running: Running, id: string): Promise<void> {
  const response = await send(running, documentPath(id, 'views'), 'POST');
  expect(response.status).toBe(204);
  expect(await response.text()).toBe('');
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  expect((JSON.parse(body) as { error: { code: string } }).error.code).toBe(code);
}

describe('検索・取得・表示の記録(document_uses)', () => {
  let rig: Rig;
  let seen: number;

  beforeEach(() => {
    rig = new Rig();
    seen = 0;
  });

  afterEach(async () => {
    await rig.dispose();
  });

  /** The rows after the last call are exactly these, in any order. */
  async function expectNewRows(...expected: readonly Use[]): Promise<void> {
    const inOrder = (uses: readonly Use[]): string[] => uses.map((use) => JSON.stringify(use)).sort();
    const rows = await vi.waitFor(() => {
      const added = rowsOf(rig).filter((row) => row.seq > seen);
      expect(inOrder(added.map((row) => [row.kind, row.via, row.file_key]))).toEqual(inOrder(expected));
      return added;
    }, WAIT);
    seen = Math.max(seen, ...rows.map((row) => row.seq));
  }

  it('F-003/AC-58 F-003/AC-40 検索はファイルごとに重複なく 1 行、0 件なら file_key が null の 1 行、本文・原本・表示は 1 行ずつ、時刻と経路(REST / MCP)を付けて足す', async () => {
    // Two files with the same content, which has several chunks that match
    const long = Array.from({ length: 12 }, (_, index) => `repeatword part${index} filler filler`).join(' ');
    rig.put('a.txt', long);
    rig.put('b.txt', long);
    rig.put('c.txt', 'repeatword singleword');
    const startedAt = Date.now();
    const running = await rig.run({ FILETTO_CHUNK_CHARACTERS: '60', FILETTO_CHUNK_OVERLAP_CHARACTERS: '0' });

    const { hits } = await search(running, 'repeatword', 100);
    const files = hits.flatMap((hit) => hit.files);
    const ids = [...new Set(files.map((file) => file.id))];
    expect(ids).toHaveLength(3);
    expect(files.length).toBeGreaterThan(ids.length);
    await expectNewRows(...ids.map((id): Use => ['search', 'rest', id]));

    // Only the files of the answer, not every file that matches
    const single = await search(running, 'singleword', 1);
    const id = single.hits[0]?.files[0]?.id ?? '';
    expect(single.hits.flatMap((hit) => hit.files)).toHaveLength(1);
    await expectNewRows(['search', 'rest', id]);

    expect((await search(running, 'nothingword')).hits).toEqual([]);
    await expectNewRows(['search', 'rest', null]);

    await okJson(await send(running, documentPath(id, 'text')));
    await expectNewRows(['text', 'rest', id]);
    await okJson(await send(running, documentPath(id, 'text?start=2&length=3')));
    await expectNewRows(['text', 'rest', id]);

    expect(await (await send(running, documentPath(id, 'content'))).text()).toBe('repeatword singleword');
    await expectNewRows(['content', 'rest', id]);

    await view(running, id);
    await expectNewRows(['view', 'rest', id]);
    // The same use again is another row
    await view(running, id);
    await expectNewRows(['view', 'rest', id]);

    expect((await callTool(running, 'search_documents', { query: 'repeatword', limit: 100 })).isError ?? false).toBe(false);
    await expectNewRows(...ids.map((key): Use => ['search', 'mcp', key]));
    expect((await callTool(running, 'search_documents', { query: 'nothingword' })).isError ?? false).toBe(false);
    await expectNewRows(['search', 'mcp', null]);
    expect((await callTool(running, 'read_document', { id })).isError ?? false).toBe(false);
    await expectNewRows(['text', 'mcp', id]);

    const rows = rowsOf(rig);
    expect(rows.map((row) => row.seq)).toEqual(rows.map((_, index) => index + 1));
    const times = rows.map((row) => Date.parse(row.at));
    for (const [index, row] of rows.entries()) {
      expect(row.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/);
      expect(times[index]).toBeGreaterThanOrEqual(startedAt - 1000);
      expect(times[index]).toBeLessThanOrEqual(Date.now());
    }
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it('F-003/AC-58 失敗した検索・取得・表示(4xx と、MCP の誤り)は記録しない。知らない id の表示は 404', async () => {
    rig.put('ok.txt', 'okword and more than ten characters');
    rig.put('other.txt', 'otherword');
    const running = await rig.run({ FILETTO_TEXT_LIMIT_CHARACTERS: '10' });
    const [hit] = (await search(running, 'okword')).hits;
    const id = hit?.files[0]?.id ?? '';
    await expectNewRows(['search', 'rest', id]);
    const otherId = (await search(running, 'otherword')).hits[0]?.files[0]?.id ?? '';
    await expectNewRows(['search', 'rest', otherId]);

    await expectError(await send(running, searchPath(' ')), 400, 'invalid-request');
    await expectError(await send(running, searchPath('okword', 101)), 400, 'invalid-request');
    await expectError(await send(running, documentPath(id, 'text')), 413, 'text-too-large');
    await expectError(await send(running, documentPath(id, 'text?start=-1')), 400, 'invalid-request');
    await expectError(await send(running, documentPath(id, 'text?length=1&revision=another')), 409, 'changed');
    await expectError(await send(running, documentPath(id, 'content?revision=another')), 409, 'changed');
    for (const target of ['text', 'content']) await expectError(await send(running, documentPath('no-such-id', target)), 404, 'not-found');
    await expectError(await send(running, documentPath('no-such-id', 'views'), 'POST'), 404, 'not-found');
    expect((await callTool(running, 'search_documents', { query: ' ' })).isError).toBe(true);
    expect((await callTool(running, 'read_document', { id })).isError).toBe(true);
    expect((await callTool(running, 'read_document', { id: 'no-such-id' })).isError).toBe(true);
    fs.rmSync(path.join(rig.sourceDir, 'ok.txt'));
    await expectError(await send(running, documentPath(id, 'content')), 404, 'not-found');

    // The next success is the only new row
    await okJson(await send(running, documentPath(otherId, 'text?length=5')));
    await expectNewRows(['text', 'rest', otherId]);
  });

  it('F-003/AC-58 表の列は seq・at・kind・via・file_key だけで、どの列にも、検索語・本文・抜粋・ファイル名・パスが入らない。記録を読む API は無い', async () => {
    rig.put('foldersecret/namesecret.txt', 'bodysecret querysecret');
    const running = await rig.run();
    const { hits } = await search(running, 'querysecret');
    const id = hits[0]?.files[0]?.id ?? '';
    expect(hits[0]?.text).toContain('bodysecret');
    await search(running, 'missingsecret');
    await okJson(await send(running, documentPath(id, 'text')));
    expect((await send(running, documentPath(id, 'content'))).status).toBe(200);
    await view(running, id);
    await callTool(running, 'search_documents', { query: 'querysecret' });
    await callTool(running, 'search_documents', { query: 'missingsecret' });
    await callTool(running, 'read_document', { id });
    await vi.waitFor(() => expect(rowsOf(rig)).toHaveLength(8), WAIT);

    const everything = rowsOf(rig).flatMap((row) => Object.values(row).map(String));
    expect(everything.filter((value) => /secret|\.txt/i.test(value))).toEqual([]);
    const columns = withLedger(rig, (db) => db.prepare('SELECT name, type, "notnull" AS required, pk FROM pragma_table_info(\'document_uses\') ORDER BY cid').all());
    expect(columns.map((column) => ({ ...column }))).toEqual([
      { name: 'seq', type: 'INTEGER', required: 0, pk: 1 },
      { name: 'at', type: 'TEXT', required: 1, pk: 0 },
      { name: 'kind', type: 'TEXT', required: 1, pk: 0 },
      { name: 'via', type: 'TEXT', required: 1, pk: 0 },
      { name: 'file_key', type: 'TEXT', required: 0, pk: 0 },
    ]);

    expect((await send(running, documentPath(id, 'views'))).status).toBeGreaterThanOrEqual(400);
    const { paths } = await okJson<{ paths: Record<string, Json> }>(await send(running, '/api/openapi.json'));
    const viewPaths = Object.entries(paths).filter(([target]) => /view|uses/.test(target));
    expect(viewPaths.map(([target, methods]) => [target, Object.keys(methods)])).toEqual([['/api/documents/{id}/views', ['post']]]);
  });

  it('F-003/AC-58 記録に失敗しても、検索・本文・原本の応答は同じ内容で返り、失敗ごとに標準エラー出力へ 1 行出す', async () => {
    rig.put('a.txt', 'appleword');
    rig.put('b.txt', 'appleword');
    const running = await rig.run();
    const before = await search(running, 'appleword');
    const id = before.hits[0]?.files[0]?.id ?? '';
    const text = await okJson<Json>(await send(running, documentPath(id, 'text')));
    await expectNewRows(...(before.hits[0]?.files ?? []).map((file): Use => ['search', 'rest', file.id]), ['text', 'rest', id]);

    withLedger(rig, (db) => db.exec('DROP TABLE document_uses'));

    const oneLine = async (action: () => Promise<void>): Promise<void> => {
      const from = rig.stderr.join('').length;
      await action();
      await vi.waitFor(() => expect(rig.stderr.join('').slice(from)).toMatch(/^[^\n]+\n$/), WAIT);
    };
    await oneLine(async () => expect(await search(running, 'appleword')).toEqual(before));
    await oneLine(async () => expect((await search(running, 'nothingword')).hits).toEqual([]));
    await oneLine(async () => expect(await okJson<Json>(await send(running, documentPath(id, 'text')))).toEqual(text));
    await oneLine(async () => {
      const response = await send(running, documentPath(id, 'content'));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('appleword');
    });
    await oneLine(async () => expect((await callTool(running, 'search_documents', { query: 'appleword' })).structuredContent).toEqual(before));
    await oneLine(async () => expect((await callTool(running, 'read_document', { id })).structuredContent).toEqual(text));
  });

  it('F-003/AC-40 検索を使えないときの表示は 503(search-unavailable)で、記録しない。前の記録は、再起動の後も残る', async () => {
    rig.put('a.txt', 'appleword');
    const first = await rig.run();
    const id = (await search(first, 'appleword')).hits[0]?.files[0]?.id ?? '';
    await view(first, id);
    await expectNewRows(['search', 'rest', id], ['view', 'rest', id]);
    const recorded = rowsOf(rig);
    await first.close();

    const notDirectory = path.join(rig.root, 'not-a-directory');
    fs.writeFileSync(notDirectory, 'this is a file');
    const brokenLore = path.join(rig.root, 'broken-lore');
    fs.mkdirSync(path.join(brokenLore, 'filetto.db'), { recursive: true });
    const starts: readonly (() => Promise<Running>)[] = [
      () => rig.run({}, HOUR, { ingestion: false }),
      () => rig.run({ FILETTO_DERIVED_PATH: notDirectory }),
      () => rig.run({ FILETTO_LORE_PATH: brokenLore }),
    ];
    for (const boot of starts) {
      const running = await boot();
      await expectError(await send(running, documentPath(id, 'views'), 'POST'), 503, 'search-unavailable');
      await expectError(await send(running, searchPath('appleword')), 503, 'search-unavailable');
      await running.close();
    }

    const again = await rig.run();
    await view(again, id);
    await expectNewRows(['view', 'rest', id]);
    expect(rowsOf(rig).slice(0, -1)).toEqual(recorded);
  });
});
