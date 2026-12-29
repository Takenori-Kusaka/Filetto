import * as fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import { contentHashOf } from '../../src/derived/index.js';
import type { ModelFiles } from '../../src/embed/index.js';
import type { ExtractionResult } from '../../src/extract/index.js';
import { openFileKeys } from '../../src/files/index.js';
import type { Ingestion, IngestionParts } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import { start } from '../../src/server/index.js';
import type { Running, StartOptions } from '../../src/server/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const UNPROCESSED_LIMIT = 'FILETTO_SEARCH_UNPROCESSED_LIMIT';
const BUNDLED_DEFAULTS = path.resolve(import.meta.dirname, '../../config/defaults.json');
/** Modification times of files that were finished long before the scan */
const OLD = new Date('2026-01-02T03:04:05.000Z');
const LATER = new Date('2026-02-03T04:05:06.000Z');
/** Upper limit of every wait. Reached only when the test fails */
const WAIT = { timeout: 8000, interval: 10 };
const SHORT_SCAN_MS = 20;
/** No second scan happens while a test runs */
const LONG_SCAN_MS = 3_600_000;
const NO_MODEL: ModelFiles = { status: 'unavailable', message: 'no model in this test' };

type Env = Record<string, string | undefined>;

interface FoundFile {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

interface SearchBody {
  readonly mode: string;
  readonly pending: number;
  readonly failed: number;
  readonly unprocessed: readonly { readonly path: string; readonly reason: string }[];
  readonly hits: readonly { readonly text: string; readonly score: number; readonly revision: string; readonly files: readonly FoundFile[] }[];
}

interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/**
 * Fakes of the parts that would start processes or use the network. The content decides the result of the extraction:
 * 'fail:<reason> ...' fails, 'unsupported ...' is unsupported, and 'hold ...' waits for `held`.
 */
class FakeParts {
  held: Gate = gate();
  readonly extracting: string[] = [];
  prepareModel: () => Promise<ModelFiles> = async () => NO_MODEL;
  embedQuery: (text: string) => Promise<Float32Array> = async () => Float32Array.of(1, 0);

  readonly parts: IngestionParts = {
    openExtractor: () => ({
      versions: { extractor: 'fake 1' },
      extract: async ({ name, content }): Promise<ExtractionResult> => {
        const text = name.endsWith('.png') ? 'ocr' : Buffer.from(content).toString('utf8');
        this.extracting.push(name);
        if (text.startsWith('hold')) await this.held.opened;
        if (text.startsWith('unsupported')) return { status: 'unsupported' };
        const reason = /^fail:(timeout|crashed|error|empty)/.exec(text)?.[1] as 'timeout' | 'crashed' | 'error' | 'empty' | undefined;
        if (reason !== undefined) return { status: 'failed', reason, message: 'failed on purpose', durationMs: 1 };
        return { status: 'ok', segments: [{ text, position: { kind: 'order', index: 1 } }], usedOcr: false, durationMs: 1 };
      },
      close: async () => undefined,
    }),
    ensureModelFiles: () => this.prepareModel(),
    openEmbedder: () => ({
      dimensions: 2,
      versions: { model: 'fake 1' },
      embedPassages: async (texts) => texts.map(() => Float32Array.of(1, 0)),
      embedQuery: (text) => this.embedQuery(text),
      close: async () => undefined,
    }),
    openTokenizer: async () => ({
      versions: { tokenizer: 'words 1' },
      tokens: (text) =>
        text
          .toLowerCase()
          .split(/[^\p{L}\p{N}]+/u)
          .filter((word) => word !== ''),
    }),
  };
}

const pathsIn = (body: SearchBody): string[] => body.hits.flatMap((hit) => hit.files.map((file) => file.path));

function fileIn(body: SearchBody, target: string): FoundFile {
  const file = body.hits.flatMap((hit) => hit.files).find((candidate) => candidate.path === target);
  if (file === undefined) throw new Error(`${target} must be in the hits, but they have: ${pathsIn(body).join(', ')}`);
  return file;
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } };
  expect(body.error?.code).toBe(code);
  expect(typeof body.error?.message).toBe('string');
}

describe('GET /api/search', () => {
  let tempRoot: string;
  let sourceDir: string;
  let derivedPath: string;
  let lorePath: string;
  let fake: FakeParts;
  let runnings: Running[];
  let stderr: string[];
  let releases: (() => void)[];

  function put(relativePath: string, content: string, modifiedAt: Date = OLD): void {
    const target = path.join(sourceDir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.utimesSync(target, modifiedAt, modifiedAt);
  }

  async function boot(scanIntervalMs: number, extraEnv: Env = {}, overrides: Partial<StartOptions> = {}): Promise<Running> {
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: sourceDir,
        FILETTO_LORE_PATH: lorePath,
        FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
        FILETTO_DERIVED_PATH: derivedPath,
        ...extraEnv,
      },
      stderr: { write: (text: string) => stderr.push(text) },
      listen: false,
      ingestion: { parts: fake.parts, scanIntervalMs },
      ...overrides,
    });
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
    runnings.push(result.running);
    return result.running;
  }

  function ingestionOf(running: Running): Ingestion {
    if (running.ingestion === undefined) throw new Error('running.ingestion must be present');
    return running.ingestion;
  }

  /** Starts, and waits until the files of the first scan are processed. */
  async function bootSettled(scanIntervalMs: number, extraEnv: Env = {}): Promise<Running> {
    const running = await boot(scanIntervalMs, extraEnv);
    await ingestionOf(running).settled();
    return running;
  }

  async function send(running: Running, target: string, method = 'GET', body?: unknown): Promise<Response> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
      init.body = JSON.stringify(body);
    }
    return await running.handle(new Request(`http://localhost${target}`, init));
  }

  const request = (running: Running, query: Readonly<Record<string, string>>): Promise<Response> =>
    send(running, `/api/search?${new URLSearchParams(query).toString()}`);

  async function search(running: Running, q: string, limit?: number): Promise<SearchBody> {
    const response = await request(running, { q, ...(limit === undefined ? {} : { limit: String(limit) }) });
    expect(response.status).toBe(200);
    return (await response.json()) as SearchBody;
  }

  async function remove(running: Running, target: string): Promise<string> {
    const response = await send(running, `/api/files?path=${encodeURIComponent(target)}`, 'DELETE');
    expect(response.status).toBe(200);
    return ((await response.json()) as { id: string }).id;
  }

  async function move(running: Running, from: string, to: string): Promise<void> {
    expect((await send(running, '/api/files/move', 'POST', { from, to })).status).toBe(200);
  }

  async function callTool(running: Running, name: string, args: Record<string, string>): Promise<void> {
    const response = await send(running, '/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as { result?: { isError?: boolean } };
    expect(result).toBeDefined();
    expect(result?.isError ?? false).toBe(false);
  }

  /** The identifier that GET /api/versions uses, through a second connection. */
  function versionKeyOf(target: string): string | undefined {
    const ledger = openLedger({ path: path.join(lorePath, 'filetto.db') });
    try {
      return openFileKeys(ledger).find(target);
    } finally {
      ledger.close();
    }
  }

  /** Makes the reading of one original wait, so that the scan stops in the middle. */
  function holdReading(name: string): { readonly reached: Promise<void>; release(): void } {
    const reached = gate();
    const released = gate();
    const original = fsPromises.open;
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      if (path.basename(String(args[0])) === name) {
        reached.open();
        await released.opened;
      }
      return await original(...args);
    });
    syncBuiltinESMExports();
    const release = (): void => {
      released.open();
      spy.mockRestore();
      syncBuiltinESMExports();
    };
    releases.push(release);
    return { reached: reached.opened, release };
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-search-')));
    sourceDir = path.join(tempRoot, 'source');
    derivedPath = path.join(tempRoot, 'derived');
    lorePath = path.join(tempRoot, 'lore');
    fs.mkdirSync(sourceDir);
    fake = new FakeParts();
    runnings = [];
    stderr = [];
    releases = [];
  });

  afterEach(async () => {
    fake.held.open();
    for (const release of releases) release();
    for (const running of runnings) {
      try {
        await running.close();
      } catch {
        // cleanup only
      }
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('候補と識別子', () => {
    it('F-003/AC-7 候補は点の高い順で、抜粋・点・内容の版と、その内容を持つファイルすべての id・name・path(昇順)を持つ', async () => {
      put('z.txt', 'apple pie');
      put('docs/a.txt', 'apple pie');
      put('b.txt', 'apple with many other words that make this text much longer than the first');
      put('c.txt', 'banana');
      const running = await bootSettled(LONG_SCAN_MS);

      const body = await search(running, 'apple');

      expect(body).toMatchObject({ pending: 0, failed: 0, unprocessed: [] });
      expect(body.hits).toHaveLength(2);
      const scores = body.hits.map((hit) => hit.score);
      expect(scores.every((score) => typeof score === 'number')).toBe(true);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
      const pie = body.hits.find((hit) => hit.text === 'apple pie');
      expect(pie?.files.map(({ name, path: target }) => ({ name, path: target }))).toEqual([
        { name: 'a.txt', path: 'docs/a.txt' },
        { name: 'z.txt', path: 'z.txt' },
      ]);
      const other = body.hits.find((hit) => hit !== pie);
      expect(other?.text).toContain('many other words');
      expect(other?.files.map((file) => file.path)).toEqual(['b.txt']);
      for (const hit of body.hits) expect(hit.revision).toEqual(expect.stringMatching(/./));
      expect(other?.revision).not.toBe(pie?.revision);

      const none = await search(running, 'cherry');
      expect(none.hits).toEqual([]);
    });

    it('F-003/AC-1 F-003/AC-4 F-003/AC-5 id は、同じ内容の 2 件でも別の値で、バージョンの識別子と同じ。内容のハッシュ・内容の版・パスではない', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'apple');
      const running = await bootSettled(LONG_SCAN_MS);

      const body = await search(running, 'apple');

      const a = fileIn(body, 'a.txt');
      const b = fileIn(body, 'b.txt');
      expect(a.id).not.toBe(b.id);
      expect(a.id).toBe(versionKeyOf('a.txt'));
      expect(b.id).toBe(versionKeyOf('b.txt'));
      const others = [contentHashOf(Buffer.from('apple')), body.hits[0]?.revision, a.path, b.path];
      expect(others).not.toContain(a.id);
      expect(others).not.toContain(b.id);
    });

    it('F-003/AC-2 F-003/AC-3 id は、移動・上書き・ゴミ箱からの復元・再起動の後も同じ。revision は内容が変わると変わる', async () => {
      put('a.txt', 'apple');
      put('copy.txt', 'apple');
      const running = await bootSettled(SHORT_SCAN_MS);
      const first = await search(running, 'apple');
      const { id } = fileIn(first, 'a.txt');
      const copyId = fileIn(first, 'copy.txt').id;

      await move(running, 'a.txt', 'renamed.txt');
      const moved = await search(running, 'apple');
      expect(fileIn(moved, 'renamed.txt')).toEqual({ id, name: 'renamed.txt', path: 'renamed.txt' });
      expect(moved.hits[0]?.revision).toBe(first.hits[0]?.revision);

      put('renamed.txt', 'banana split', LATER);
      const overwritten = await vi.waitFor(async () => {
        const body = await search(running, 'banana');
        expect(pathsIn(body)).toEqual(['renamed.txt']);
        return body;
      }, WAIT);
      expect(fileIn(overwritten, 'renamed.txt').id).toBe(id);
      expect(overwritten.hits[0]?.revision).not.toBe(first.hits[0]?.revision);

      const trashId = await remove(running, 'renamed.txt');
      expect((await send(running, `/api/trash/${encodeURIComponent(trashId)}/restore`, 'POST')).status).toBe(200);
      await vi.waitFor(async () => expect(fileIn(await search(running, 'banana'), 'renamed.txt').id).toBe(id), WAIT);

      await running.close();
      const restarted = await bootSettled(LONG_SCAN_MS);
      expect(fileIn(await search(restarted, 'banana'), 'renamed.txt').id).toBe(id);
      expect(fileIn(await search(restarted, 'apple'), 'copy.txt').id).toBe(copyId);
    });
  });

  describe('Filetto の操作の反映(次の走査を待たない)', () => {
    it('F-003/AC-8 REST の削除と移動の応答の直後から、消したファイルと古いパスは出ず、新しいパスで出る', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'apple');
      put('c.txt', 'cherry');
      put('failed.txt', 'fail:error one');
      put('failed-too.txt', 'fail:empty two');
      const running = await bootSettled(LONG_SCAN_MS);
      const before = await search(running, 'apple');
      expect(pathsIn(before)).toEqual(['a.txt', 'b.txt']);
      expect(before.failed).toBe(2);

      // One of the two files with the same content
      await remove(running, 'a.txt');
      expect(pathsIn(await search(running, 'apple'))).toEqual(['b.txt']);

      await move(running, 'b.txt', 'moved.txt');
      for (let count = 0; count < 5; count += 1) {
        const after = await search(running, 'apple');
        expect(after.hits.flatMap((hit) => hit.files)).toEqual([{ id: fileIn(before, 'b.txt').id, name: 'moved.txt', path: 'moved.txt' }]);
        expect(after.pending).toBe(0);
      }

      await remove(running, 'c.txt');
      expect((await search(running, 'cherry')).hits).toEqual([]);

      await remove(running, 'failed.txt');
      await move(running, 'failed-too.txt', 'still-failed.txt');
      expect(await search(running, 'apple')).toMatchObject({ pending: 0, failed: 1, unprocessed: [{ path: 'still-failed.txt', reason: 'empty' }] });
    });

    it('F-003/AC-8 MCP の delete_file と move_file の応答の直後から、消したファイルと古いパスは出ず、新しいパスで出る', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'banana');
      const running = await bootSettled(LONG_SCAN_MS);
      const { id } = fileIn(await search(running, 'banana'), 'b.txt');
      expect(pathsIn(await search(running, 'apple'))).toEqual(['a.txt']);

      await callTool(running, 'delete_file', { path: 'a.txt' });
      expect((await search(running, 'apple')).hits).toEqual([]);

      await callTool(running, 'move_file', { from: 'b.txt', to: 'moved.txt' });
      for (let count = 0; count < 5; count += 1) {
        expect((await search(running, 'banana')).hits.flatMap((hit) => hit.files)).toEqual([{ id, name: 'moved.txt', path: 'moved.txt' }]);
      }
    });

    it('F-003/AC-8 走査の最中に削除・移動しても、走査が終わった後に、消したファイルと古いパスは戻らない', async () => {
      // The processed copy keeps the content known: a path that comes back would be a hit at once
      put('copy.txt', 'apple');
      put('deleted.txt', 'apple');
      put('from.txt', 'banana');
      await (await bootSettled(LONG_SCAN_MS)).close();
      // The second start scans again: it has listed every file and has read the changed ones when it stops at z.txt
      put('a-new.txt', 'apple');
      put('deleted.txt', 'apple', LATER);
      put('from.txt', 'banana', LATER);
      put('z.txt', 'zebra');
      const reading = holdReading('z.txt');
      const running = await boot(LONG_SCAN_MS);
      await reading.reached;
      expect(pathsIn(await search(running, 'apple'))).toEqual(['copy.txt', 'deleted.txt']);

      await remove(running, 'deleted.txt');
      await remove(running, 'a-new.txt');
      await move(running, 'from.txt', 'to.txt');
      expect(pathsIn(await search(running, 'apple'))).toEqual(['copy.txt']);
      expect(pathsIn(await search(running, 'banana'))).toEqual(['to.txt']);

      reading.release();
      await ingestionOf(running).settled();
      // The interrupted scan did finish
      expect(pathsIn(await search(running, 'zebra'))).toEqual(['z.txt']);
      const after = await search(running, 'apple');
      expect(pathsIn(after)).toEqual(['copy.txt']);
      expect(after).toMatchObject({ pending: 0, failed: 0, unprocessed: [] });
      expect(pathsIn(await search(running, 'banana'))).toEqual(['to.txt']);
    });

    it('F-003/AC-8 抽出の最中に削除・移動しても、消したファイルは候補にも unprocessed にも戻らず、移動したファイルは新しいパスだけで出る', async () => {
      put('a.txt', 'hold apple');
      put('b.txt', 'banana');
      put('c.txt', 'cherry');
      const running = await boot(LONG_SCAN_MS);
      await vi.waitFor(() => expect(fake.extracting).toContain('a.txt'), WAIT);
      expect((await search(running, 'apple')).unprocessed.map((file) => file.path)).toEqual(['a.txt', 'b.txt', 'c.txt']);

      await remove(running, 'a.txt');
      await move(running, 'b.txt', 'moved.txt');
      expect(await search(running, 'apple')).toMatchObject({
        pending: 2,
        unprocessed: [
          { path: 'c.txt', reason: 'pending' },
          { path: 'moved.txt', reason: 'pending' },
        ],
        hits: [],
      });

      fake.held.open();
      await ingestionOf(running).settled();
      expect(await search(running, 'apple')).toMatchObject({ pending: 0, failed: 0, unprocessed: [], hits: [] });
      expect(pathsIn(await search(running, 'banana'))).toEqual(['moved.txt']);
      expect(pathsIn(await search(running, 'cherry'))).toEqual(['c.txt']);
    });
  });

  describe('未処理と失敗', () => {
    it('F-003/AC-9 F-003/AC-10 未処理のファイルは候補に出ず、未処理と失敗の件数と、path の昇順の理由を返す。対象外は数えない', async () => {
      put('b-ok.txt', 'apple');
      put('c-timeout.txt', 'fail:timeout apple');
      put('a-crashed.txt', 'fail:crashed apple');
      put('d-error.txt', 'fail:error apple');
      put('e-empty.txt', 'fail:empty apple');
      put('f-empty-copy.txt', 'fail:empty apple');
      put('g-unsupported.bin', 'unsupported apple');
      put('y.txt', 'hold apple');
      put('z.txt', 'apple in the queue');
      const running = await boot(SHORT_SCAN_MS);
      await vi.waitFor(() => expect(fake.extracting).toContain('y.txt'), WAIT);

      const body = await search(running, 'apple');
      expect(pathsIn(body)).toEqual(['b-ok.txt']);
      expect(body).toMatchObject({ pending: 2, failed: 5 });
      expect(body.unprocessed).toEqual([
        { path: 'a-crashed.txt', reason: 'crashed' },
        { path: 'c-timeout.txt', reason: 'timeout' },
        { path: 'd-error.txt', reason: 'error' },
        { path: 'e-empty.txt', reason: 'empty' },
        { path: 'f-empty-copy.txt', reason: 'empty' },
        { path: 'y.txt', reason: 'pending' },
        { path: 'z.txt', reason: 'pending' },
      ]);

      // Updated files wait again, and are counted once
      put('d-error.txt', 'apple, now readable', LATER);
      put('b-ok.txt', 'apple, second edition', LATER);
      const updated = await vi.waitFor(async () => {
        const next = await search(running, 'apple');
        expect(next.pending).toBe(4);
        return next;
      }, WAIT);
      expect(updated.failed).toBe(4);
      expect(updated.hits).toEqual([]);
      expect(updated.unprocessed.filter((file) => file.path === 'd-error.txt')).toEqual([{ path: 'd-error.txt', reason: 'pending' }]);
      expect(updated.unprocessed).toContainEqual({ path: 'b-ok.txt', reason: 'pending' });

      fake.held.open();
      await vi.waitFor(async () => {
        const done = await search(running, 'apple');
        expect(done).toMatchObject({ pending: 0, failed: 4 });
        expect(pathsIn(done).sort()).toEqual(['b-ok.txt', 'd-error.txt', 'y.txt', 'z.txt']);
      }, WAIT);
    });

    it('F-003/AC-10 unprocessed は、既定で 20 件まで。pending は全部の数', async () => {
      for (let index = 0; index < 21; index += 1) put(`${String(index).padStart(2, '0')}.txt`, `hold ${index}`);
      const running = await boot(LONG_SCAN_MS);
      await vi.waitFor(() => expect(ingestionOf(running).status().pending).toBe(21), WAIT);

      const body = await search(running, 'apple');

      expect(body.pending).toBe(21);
      expect(body.unprocessed.map((file) => file.path)).toEqual(Array.from({ length: 20 }, (_unused, index) => `${String(index).padStart(2, '0')}.txt`));
    });

    it.each([
      ['0', []],
      ['2', ['a.txt', 'b.txt']],
    ] as const)('F-003/AC-10 上限が %s のとき、unprocessed はその件数まで。pending と failed は全部の数', async (limit, expected) => {
      put('a.txt', 'fail:error 1');
      put('b.txt', 'fail:error 2');
      put('c.txt', 'fail:error 3');
      put('d.txt', 'hold');
      const running = await boot(LONG_SCAN_MS, { [UNPROCESSED_LIMIT]: limit });
      await vi.waitFor(() => expect(fake.extracting).toContain('d.txt'), WAIT);

      const body = await search(running, 'apple');

      expect(body).toMatchObject({ pending: 1, failed: 3 });
      expect(body.unprocessed.map((file) => file.path)).toEqual(expected);
    });

    it('F-003/AC-10 環境変数を省くと、既定値のファイルの値を使う', async () => {
      const defaultsPath = path.join(tempRoot, 'defaults.json');
      const bundled = JSON.parse(fs.readFileSync(BUNDLED_DEFAULTS, 'utf8')) as Record<string, string>;
      fs.writeFileSync(defaultsPath, JSON.stringify({ ...bundled, [UNPROCESSED_LIMIT]: '1' }));
      put('a.txt', 'fail:error 1');
      put('b.txt', 'fail:error 2');
      const running = await boot(LONG_SCAN_MS, {}, { defaultsPath });
      await ingestionOf(running).settled();

      expect(await search(running, 'apple')).toMatchObject({ failed: 2, unprocessed: [{ path: 'a.txt', reason: 'error' }] });
      expect((await search(running, 'apple')).unprocessed).toHaveLength(1);
    });
  });

  describe('要求の検査', () => {
    it('F-003/AC-41 F-003/AC-42 limit は 1〜100(省略は 10)で、候補はチャンクの数で数える。q は 1,000 字(コードポイント)まで', async () => {
      // One long document: far more than 100 chunks that all match
      put('long.txt', Array.from({ length: 5000 }, (_unused, index) => `apple ${index}`).join(' '));
      const running = await bootSettled(LONG_SCAN_MS);

      expect((await search(running, 'apple')).hits).toHaveLength(10);
      expect((await search(running, 'apple', 1)).hits).toHaveLength(1);
      const all = await search(running, 'apple', 100);
      expect(all.hits).toHaveLength(100);
      expect(new Set(pathsIn(all))).toEqual(new Set(['long.txt']));

      // The second one has 1,000 code points in 2,000 UTF-16 units
      for (const q of ['a'.repeat(1000), '𠮷'.repeat(1000)]) expect((await request(running, { q })).status).toBe(200);

      const invalid: Record<string, string>[] = [
        {},
        { q: '' },
        { q: '  ' },
        { q: '\u3000' },
        { q: ' \t\n\u3000' },
        { q: 'a'.repeat(1001) },
        { q: '𠮷'.repeat(1001) },
        ...['0', '101', '-1', '1.5', 'abc'].map((limit) => ({ q: 'apple', limit })),
      ];
      for (const query of invalid) await expectError(await request(running, query), 400, 'invalid-request');
    });
  });

  describe('検索を使えないとき', () => {
    it('F-003/AC-43 取り込みを始めていないとき、503 search-unavailable で、一覧は 200 のまま', async () => {
      put('a.txt', 'apple');
      const running = await boot(LONG_SCAN_MS, {}, { ingestion: false });

      await expectError(await request(running, { q: 'apple' }), 503, 'search-unavailable');
      expect((await send(running, '/api/files?path=')).status).toBe(200);
    });

    it('F-003/AC-43 派生物の置き場を開けないとき、503 search-unavailable で、一覧・削除・復元は 200 のまま', async () => {
      put('a.txt', 'apple');
      fs.writeFileSync(derivedPath, 'this is a file, not a directory');
      const running = await boot(LONG_SCAN_MS);

      await expectError(await request(running, { q: 'apple' }), 503, 'search-unavailable');
      const list = await send(running, '/api/files?path=');
      expect(list.status).toBe(200);
      expect(await list.text()).toContain('a.txt');
      const trashId = await remove(running, 'a.txt');
      expect((await send(running, `/api/trash/${encodeURIComponent(trashId)}/restore`, 'POST')).status).toBe(200);
    });

    it('F-003/AC-43 台帳を開けないとき、503 search-unavailable で、一覧は 200 のまま', async () => {
      put('a.txt', 'apple');
      fs.mkdirSync(path.join(lorePath, 'filetto.db'), { recursive: true });
      const running = await boot(LONG_SCAN_MS);
      expect(running.degraded).toContain('ledger');

      await expectError(await request(running, { q: 'apple' }), 503, 'search-unavailable');
      expect((await send(running, '/api/files?path=')).status).toBe(200);
    });
  });

  describe('mode', () => {
    it('F-003/AC-44 モデルが無いときと準備中は text-only で候補を返し、準備が済むと hybrid になる', async () => {
      put('a.txt', 'apple');
      const withoutModel = await bootSettled(LONG_SCAN_MS);
      const first = await search(withoutModel, 'apple');
      expect(first.mode).toBe('text-only');
      expect(pathsIn(first)).toEqual(['a.txt']);
      await withoutModel.close();

      const model = gate();
      fake.prepareModel = async () => {
        await model.opened;
        return { status: 'ready', directory: tempRoot, downloaded: [] };
      };
      const running = await boot(LONG_SCAN_MS);
      const preparing = await search(running, 'apple');
      expect(preparing.mode).toBe('text-only');
      expect(pathsIn(preparing)).toEqual(['a.txt']);

      model.open();
      await ingestionOf(running).settled();
      const ready = await search(running, 'apple');
      expect(ready.mode).toBe('hybrid');
      expect(pathsIn(ready)).toEqual(['a.txt']);
      // Only the embedding can find this one
      expect(pathsIn(await search(running, 'fruit'))).toEqual(['a.txt']);
    });

    it('F-003/AC-44 検索語の埋め込みに失敗した回だけ text-only になる。計算の最中に消したファイルは候補に出ない', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'apple too');
      fake.prepareModel = async () => ({ status: 'ready', directory: tempRoot, downloaded: [] });
      const calculating = gate();
      const slow = gate();
      releases.push(() => slow.open());
      fake.embedQuery = async (text) => {
        if (text.includes('broken')) throw new Error('failed on purpose');
        if (text.includes('slow')) {
          calculating.open();
          await slow.opened;
        }
        return Float32Array.of(1, 0);
      };
      const running = await bootSettled(LONG_SCAN_MS);

      const [good, broken, goodToo] = await Promise.all([search(running, 'apple'), search(running, 'apple broken'), search(running, 'apple')]);
      expect(good.mode).toBe('hybrid');
      expect(goodToo.mode).toBe('hybrid');
      expect(broken.mode).toBe('text-only');
      expect(pathsIn(broken).sort()).toEqual(['a.txt', 'b.txt']);
      expect((await search(running, 'apple')).mode).toBe('hybrid');

      const searching = search(running, 'apple slow');
      await calculating.opened;
      await remove(running, 'a.txt');
      slow.open();
      expect(pathsIn(await searching)).toEqual(['b.txt']);
    });
  });

  it('F-003/AC-7 GET /api/openapi.json と listApiRoutes に、この経路が載る', async () => {
    const app = createApp({ source: await openSourceRoot(sourceDir) });
    expect(listApiRoutes(app)).toContainEqual({ method: 'GET', path: '/api/search' });

    const running = await boot(LONG_SCAN_MS, {}, { ingestion: false });
    const { paths } = (await (await send(running, '/api/openapi.json')).json()) as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(paths['/api/search'] ?? {})).toContain('get');
  });
});
