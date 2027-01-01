import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentHashOf } from '../../src/derived/index.js';
import type { ExtractionResult } from '../../src/extract/index.js';
import { start } from '../../src/server/index.js';
import type { Running, StartOptions } from '../../src/server/index.js';

// Every start opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Modification times of files that were finished long before the scan */
const OLD = new Date('2026-01-02T03:04:05.000Z');
const NEWER = new Date('2026-01-03T03:04:05.000Z');
/** Upper limit of every wait. Reached only when the test fails */
const WAIT = { timeout: 8000, interval: 10 };
const HOUR = 3_600_000;
const FAST = 20;
/** Not in CP932, and no Japanese form */
const REMAINING = '\u{20BB7}';

type Json = Record<string, unknown>;

/** A temporary source directory, a fake extractor and the app without a port. */
class Rig {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-f003-')));
  readonly sourceDir = path.join(this.root, 'source');
  readonly lorePath = path.join(this.root, 'lore');
  readonly stderr: string[] = [];
  /** Every text that was given to the tokenizer */
  readonly tokenized: string[] = [];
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
              this.tokenized.push(text);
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

interface ToolResult {
  readonly isError?: boolean;
  readonly content: readonly { readonly type: string; readonly text?: string }[];
  readonly structuredContent: Json;
}

interface RpcMessage {
  readonly result?: Json;
  readonly error?: Json;
}

interface SearchBody {
  readonly mode: string;
  readonly failed: number;
  readonly unprocessed: readonly Json[];
  readonly hits: readonly { readonly revision: string; readonly notes: readonly Json[]; readonly files: readonly { readonly id: string; readonly path: string }[] }[];
}

async function rpc(running: Running, method: string, params: Json): Promise<RpcMessage> {
  const response = await send(running, '/mcp', 'POST', { jsonrpc: '2.0', id: 1, method, params });
  return JSON.parse(await response.text()) as RpcMessage;
}

/** Calls a tool. `content` must be `structuredContent` as one JSON text, for successes and for errors. */
async function call(running: Running, name: string, args: Json): Promise<ToolResult> {
  const message = await rpc(running, 'tools/call', { name, arguments: args });
  if (message.result === undefined) throw new Error(`${name} must return a result: ${JSON.stringify(message)}`);
  const result = message.result as unknown as ToolResult;
  expect(result.structuredContent, JSON.stringify(message)).toBeDefined();
  expect(result.content).toHaveLength(1);
  expect(result.content[0]?.type).toBe('text');
  expect(JSON.parse(result.content[0]?.text ?? '')).toEqual(result.structuredContent);
  return result;
}

const queryOf = (args: Json): string => new URLSearchParams(Object.entries(args).map(([name, value]) => [name, String(value)])).toString();
const getSearch = (running: Running, { query, ...rest }: Json): Promise<Response> => send(running, `/api/search?${queryOf({ q: query, ...rest })}`);
const getText = (running: Running, { id, ...rest }: Json): Promise<Response> => send(running, `/api/documents/${encodeURIComponent(String(id))}/text?${queryOf(rest)}`);

/** Both ways succeed with the same body, which is returned. */
async function sameBody<T>(rest: () => Promise<Response>, tool: () => Promise<ToolResult>, label: string): Promise<T> {
  const body = await okJson<Json>(await rest());
  const result = await tool();
  expect(result.isError ?? false, label).toBe(false);
  expect(result.structuredContent, label).toEqual(body);
  return body as T;
}

/** The tool fails with the promised shape. Returns the error without its message. */
async function toolError(tool: Promise<ToolResult>, label: string): Promise<Json> {
  const result = await tool;
  expect(result.isError, label).toBe(true);
  expect(Object.keys(result.structuredContent), label).toEqual(['error']);
  const { message, ...error } = result.structuredContent['error'] as Json;
  expect(message, label).toEqual(expect.stringMatching(/./));
  return error;
}

async function restError(response: Response, status: number): Promise<Json> {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  const { message: _message, ...error } = (JSON.parse(body) as { error: Json }).error;
  return error;
}

const search = async (running: Running, query: string): Promise<SearchBody> => await okJson<SearchBody>(await getSearch(running, { query }));

async function fileOf(running: Running, keyword: string): Promise<{ id: string; revision: string }> {
  const hit = (await search(running, keyword)).hits[0];
  if (hit === undefined) throw new Error(`the search must find ${keyword}`);
  return { id: hit.files[0]?.id ?? '', revision: hit.revision };
}

describe('MCP のツール search_documents・read_document', () => {
  let rig: Rig;

  beforeEach(() => {
    rig = new Rig();
  });

  afterEach(async () => {
    await rig.dispose();
  });

  it('F-003/AC-19 F-003/AC-20 F-003/AC-21 F-003/AC-22 tools/list は、HTTP でも標準入出力でも、同じ 6 つの定義を同じ順で返す', async () => {
    const http = await rig.run();
    const { tools } = (await rpc(http, 'tools/list', {})).result as { tools: { name: string; description?: string; inputSchema: { properties?: Json; required?: string[] } }[] };
    await http.close();

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let written = '';
    stdout.on('data', (chunk: Buffer) => (written += chunk.toString('utf8')));
    const answerTo = (id: number): Promise<Json> =>
      vi.waitFor(() => {
        const lines = written.split('\n').slice(0, -1);
        const message = lines.map((line) => JSON.parse(line) as Json).find((candidate) => candidate['id'] === id);
        if (message === undefined) throw new Error(`no answer to ${id} yet`);
        return message;
      }, WAIT);
    const running = await rig.run({}, HOUR, { ingestion: false, argv: ['--mcp-stdio'], stdio: { stdin, stdout } });
    expect(running.mode).toBe('mcp-stdio');
    const initialize = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } };
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initialize })}\n`);
    await answerTo(1);
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    expect(((await answerTo(2))['result'] as Json)['tools']).toEqual(tools);

    expect(tools.map((tool) => tool.name)).toEqual(['delete_file', 'move_file', 'restore_file', 'list_trash', 'search_documents', 'read_document']);
    const argumentsOf = (name: string): unknown => {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema;
      return { names: Object.keys(schema?.properties ?? {}).sort(), required: schema?.required };
    };
    expect(argumentsOf('search_documents')).toEqual({ names: ['include', 'limit', 'query'], required: ['query'] });
    expect(argumentsOf('read_document')).toEqual({ names: ['id', 'length', 'revision', 'start'], required: ['id'] });
  });

  it('F-003/AC-22 search_documents は、同じ条件の GET /api/search の 200 と同じ本文を返す(付記・位置・未処理・件数の上限を含む)', async () => {
    const page = { kind: 'page-box', page: 3, box: [0, 0, 1, 1] } as const;
    rig.extracts('scan bytes', { status: 'unreadable', segments: [{ text: `scanword ${REMAINING}`, position: page }], usedOcr: true, durationMs: 1 });
    rig.put('資料/scan.pdf', 'scan bytes');
    for (const reason of ['timeout', 'crashed'] as const) {
      rig.extracts(reason, { status: 'failed', reason, message: 'for the test', durationMs: 1 });
      rig.put(`${reason}.txt`, reason);
    }
    // One file with more than 11 chunks, each with the keyword
    rig.put('many.txt', Array.from({ length: 40 }, (_, index) => `manyword number${index}`).join(' '));
    rig.put('twin-a.txt', 'twinword');
    rig.put('twin-b.txt', 'twinword');
    const running = await rig.run({ FILETTO_SEARCH_UNPROCESSED_LIMIT: '1', FILETTO_CHUNK_CHARACTERS: '40', FILETTO_CHUNK_OVERLAP_CHARACTERS: '0' });
    const same = (args: Json): Promise<SearchBody> => sameBody(() => getSearch(running, args), () => call(running, 'search_documents', args), JSON.stringify(args).slice(0, 80));

    const scan = await same({ query: 'scanword' });
    expect(scan).toMatchObject({ failed: 2, hits: [{ location: { status: 'known' } }] });
    expect(scan.unprocessed).toHaveLength(1);
    expect(scan.hits[0]?.notes).toHaveLength(2);
    expect((await same({ query: 'twinword' })).hits[0]?.files).toHaveLength(2);
    expect((await same({ query: 'nothingword' })).hits).toEqual([]);
    expect((await same({ query: 'manyword' })).hits).toHaveLength(10);
    expect((await same({ query: 'manyword', limit: 1 })).hits).toHaveLength(1);
    expect((await same({ query: 'manyword', limit: 11 })).hits).toHaveLength(11);
    expect((await same({ query: 'manyword', limit: 100 })).hits.length).toBeGreaterThan(11);
    // 1,000 characters are allowed, counted as code points
    await same({ query: '😀'.repeat(1000) });
  });

  it('F-003/AC-22 検索語が空・空白だけ・1,000 字超なら invalid-request。引数の型が定義に合わなければ誤りになり、検索は行わない', async () => {
    rig.put('a.txt', 'controlword');
    const running = await rig.run();
    for (const query of ['', '   ', '\u3000\t\n', 'x'.repeat(1001)]) {
      const label = JSON.stringify(query).slice(0, 20);
      const error = await toolError(call(running, 'search_documents', { query }), label);
      expect(error, label).toEqual({ code: 'invalid-request' });
      expect(await restError(await getSearch(running, { query }), 400), label).toEqual(error);
    }

    const refused = async (name: string, args: Json): Promise<void> => {
      const message = await rpc(running, 'tools/call', { name, arguments: args });
      expect(message.error !== undefined || message.result?.['isError'] === true, `${name} ${JSON.stringify(args)}`).toBe(true);
    };
    for (const limit of [0, -1, 101, 1.5, 'ten']) await refused('search_documents', { query: 'refusedword', limit });
    await refused('search_documents', {});
    await refused('search_documents', { query: 5 });

    const control = await call(running, 'search_documents', { query: 'controlword', limit: 100 });
    expect(control.isError ?? false).toBe(false);
    const { id } = await fileOf(running, 'controlword');
    expect(rig.tokenized.some((text) => text.includes('controlword'))).toBe(true);
    expect(rig.tokenized.filter((text) => text.includes('refusedword'))).toEqual([]);

    for (const range of [{ start: -1 }, { start: 1.5 }, { start: 'one' }, { length: 0 }, { length: -1 }, { length: 1.5 }]) await refused('read_document', { id, ...range });
    await refused('read_document', {});
    expect((await call(running, 'read_document', { id, start: 0, length: 1 })).structuredContent).toMatchObject({ text: 'c' });
  });

  it('F-003/AC-22 read_document は、GET /api/documents/{id}/text の 200 と同じ本文を返す(範囲・版・読み取れなかった文書を含む)', async () => {
    const whole = 'a😀𠮷b rangeword あ😀い';
    const total = [...whole].length;
    rig.put('資料/range.txt', whole);
    rig.extracts('blurred', { status: 'unreadable', segments: [{ text: 'blurredword', position: null }], usedOcr: true, durationMs: 1 });
    rig.put('blurred.png', 'blurred');
    const running = await rig.run();
    const same = (args: Json): Promise<Json> => sameBody(() => getText(running, args), () => call(running, 'read_document', args), JSON.stringify(args));

    const { id, revision } = await fileOf(running, 'rangeword');
    expect(await same({ id })).toMatchObject({ id, name: 'range.txt', path: '資料/range.txt', revision, status: 'ok', totalCharacters: total, start: 0, text: whole });
    expect(await same({ id, start: 1, length: 2 })).toMatchObject({ start: 1, text: '😀𠮷' });
    expect(await same({ id, start: total - 2 })).toMatchObject({ text: '😀い' });
    expect(await same({ id, length: 2, revision })).toMatchObject({ start: 0, text: 'a😀' });
    expect(await same({ id, start: total + 5, length: 1 })).toMatchObject({ text: '' });
    expect(await same({ id: (await fileOf(running, 'blurredword')).id })).toMatchObject({ status: 'unreadable', text: 'blurredword' });
  });

  it('F-003/AC-22 read_document の失敗は、REST と同じ code と、同じ項目(reason・totalCharacters)を返す', async () => {
    const words = ['failed', 'unsupported', 'waiting', 'long', 'trashed'] as const;
    for (const word of words) rig.put(`${word}.txt`, `${word}word`);
    const running = await rig.run({ FILETTO_TEXT_LIMIT_CHARACTERS: '20' }, FAST);
    const ids = new Map<string, string>();
    for (const word of words) ids.set(word, (await fileOf(running, `${word}word`)).id);
    const args = (word: (typeof words)[number], rest: Json = {}): Json => ({ id: ids.get(word), ...rest });
    const same = async (input: Json, status: number, expected: Json): Promise<void> => {
      const label = JSON.stringify(expected);
      expect(await restError(await getText(running, input), status), label).toEqual(expected);
      expect(await toolError(call(running, 'read_document', input), label), label).toEqual(expected);
    };

    await same({ id: 'no-such-id' }, 404, { code: 'not-found' });
    await same(args('long', { revision: 'another-revision' }), 409, { code: 'changed' });

    await okJson(await send(running, '/api/files?path=trashed.txt', 'DELETE'));
    await same(args('trashed'), 404, { code: 'not-found' });

    rig.extracts('broken', { status: 'failed', reason: 'timeout', message: 'for the test', durationMs: 1 });
    rig.put('failed.txt', 'broken', NEWER);
    await vi.waitFor(() => same(args('failed'), 409, { code: 'no-text', reason: 'timeout' }), WAIT);
    rig.extracts('binary', { status: 'unsupported' });
    rig.put('unsupported.txt', 'binary', NEWER);
    await vi.waitFor(() => same(args('unsupported'), 409, { code: 'no-text', reason: 'unsupported' }), WAIT);

    const long = `secretword ${'あ'.repeat(10)}`;
    rig.put('long.txt', long, NEWER);
    await vi.waitFor(() => same(args('long'), 413, { code: 'text-too-large', totalCharacters: 21 }), WAIT);
    expect(JSON.stringify(await call(running, 'read_document', args('long')))).not.toContain('secretword');
    expect((await call(running, 'read_document', args('long', { length: 20 }))).structuredContent).toMatchObject({ totalCharacters: 21, text: long.slice(0, 20) });

    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    rig.extracts('updated', async () => {
      await gate;
      return { status: 'ok', segments: [{ text: 'updated text', position: null }], usedOcr: false, durationMs: 1 };
    });
    rig.put('waiting.txt', 'updated', NEWER);
    try {
      await vi.waitFor(() => same(args('waiting'), 409, { code: 'not-ready' }), WAIT);
    } finally {
      finish();
    }
  });

  it('F-003/AC-23 delete_file は、確認を求めずに 1 回の呼び出しでゴミ箱へ移し、search_documents と read_document からすぐ消える', async () => {
    rig.put('docs/a.txt', 'appleword');
    const running = await rig.run();
    const { id } = await fileOf(running, 'appleword');
    expect((await call(running, 'search_documents', { query: 'appleword' })).structuredContent).toMatchObject({ hits: [{ files: [{ id, path: 'docs/a.txt' }] }] });

    const deleted = await call(running, 'delete_file', { path: 'docs/a.txt' });

    expect(deleted.isError ?? false).toBe(false);
    expect(fs.existsSync(path.join(rig.sourceDir, 'docs', 'a.txt'))).toBe(false);
    expect((await call(running, 'list_trash', {})).structuredContent).toMatchObject({ items: [{ id: deleted.structuredContent['id'], originalPath: 'docs/a.txt' }] });
    expect((await call(running, 'search_documents', { query: 'appleword' })).structuredContent).toMatchObject({ hits: [] });
    expect(await toolError(call(running, 'read_document', { id }), 'deleted')).toEqual({ code: 'not-found' });
  });

  it('F-003/AC-22 検索を使えないとき(取り込みなし・派生物の置き場・台帳を開けない)は、どちらのツールも unavailable を返す', async () => {
    rig.put('a.txt', 'appleword');
    const first = await rig.run();
    const { id } = await fileOf(first, 'appleword');
    await first.close();

    const notDirectory = path.join(rig.root, 'not-a-directory');
    fs.writeFileSync(notDirectory, 'this is a file');
    const brokenLore = path.join(rig.root, 'broken-lore');
    fs.mkdirSync(path.join(brokenLore, 'filetto.db'), { recursive: true });
    const starts: readonly (readonly [label: string, boot: () => Promise<Running>])[] = [
      ['no ingestion', () => rig.run({}, HOUR, { ingestion: false })],
      ['derived', () => rig.run({ FILETTO_DERIVED_PATH: notDirectory })],
      ['ledger', () => rig.run({ FILETTO_LORE_PATH: brokenLore })],
    ];
    for (const [label, boot] of starts) {
      const running = await boot();
      expect((await getSearch(running, { query: 'appleword' })).status, label).toBe(503);
      expect(await toolError(call(running, 'search_documents', { query: 'appleword' }), label), label).toEqual({ code: 'unavailable' });
      expect(await toolError(call(running, 'read_document', { id }), label), label).toEqual({ code: 'unavailable' });
      await running.close();
    }
  });
});
