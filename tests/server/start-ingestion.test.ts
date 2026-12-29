import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentHashOf, openDerivedStore } from '../../src/derived/index.js';
import type { ModelFiles } from '../../src/embed/index.js';
import type { Ingestion, IngestionParts } from '../../src/ingest/index.js';
import { start } from '../../src/server/index.js';
import type { Running, StartOptions, StartResult } from '../../src/server/index.js';

// Every start opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DERIVED = 'FILETTO_DERIVED_PATH';
/** Modification time of files that were finished long before the scan */
const OLD = new Date('2026-01-02T03:04:05.000Z');
/** Upper limit of every wait. Reached only when the test fails */
const WAIT = { timeout: 20_000, interval: 10 };
/** The scans follow each other closely; the tests wait for their effect */
const SCAN_INTERVAL_MS = 20;

type Env = Record<string, string | undefined>;

const sha256 = (text: string): string => contentHashOf(Buffer.from(text));

/** Fakes of the parts that would start processes or use the network. */
class FakeParts {
  extractorsOpened = 0;
  extractorsClosed = 0;
  prepareModel: () => Promise<ModelFiles> = async () => ({ status: 'unavailable', message: 'no model in this test' });

  readonly parts: IngestionParts = {
    openExtractor: () => {
      this.extractorsOpened += 1;
      return {
        versions: { extractor: 'fake 1' },
        extract: async ({ name, content }) => ({
          status: 'ok',
          segments: [{ text: name.endsWith('.png') ? 'ocr' : Buffer.from(content).toString('utf8'), position: { kind: 'order', index: 1 } }],
          usedOcr: false,
          durationMs: 5,
        }),
        close: async () => {
          this.extractorsClosed += 1;
        },
      };
    },
    ensureModelFiles: () => this.prepareModel(),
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

describe('起動の入口と取り込み(start の ingestion)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let derivedPath: string;
  let fake: FakeParts;
  let runnings: Running[];
  let stderr: string[];

  function put(relativePath: string, content: string): void {
    const target = path.join(sourceDir, relativePath);
    fs.writeFileSync(target, content);
    fs.utimesSync(target, OLD, OLD);
  }

  async function boot(extraEnv: Env = {}, overrides: Partial<StartOptions> = {}): Promise<StartResult> {
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: sourceDir,
        FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
        FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
        [DERIVED]: derivedPath,
        ...extraEnv,
      },
      stderr: { write: (text: string) => stderr.push(text) },
      listen: false,
      ingestion: { parts: fake.parts, scanIntervalMs: SCAN_INTERVAL_MS },
      ...overrides,
    });
    if (result.ok) runnings.push(result.running);
    return result;
  }

  async function bootOk(extraEnv: Env = {}, overrides: Partial<StartOptions> = {}): Promise<Running> {
    const result = await boot(extraEnv, overrides);
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
    return result.running;
  }

  function ingestionOf(running: Running): Ingestion {
    if (running.ingestion === undefined) throw new Error('running.ingestion must be present');
    return running.ingestion;
  }

  /** Hands a request to the running app without a port. */
  async function send(running: Running, target: string, method = 'GET'): Promise<Response> {
    return await running.handle(new Request(`http://localhost${target}`, { method }));
  }

  async function pathsOf(running: Running, query: string): Promise<string[]> {
    return (await ingestionOf(running).search.search(query)).hits.flatMap((hit) => hit.paths);
  }

  async function untilFound(running: Running, query: string, paths: readonly string[]): Promise<void> {
    await vi.waitFor(async () => expect(await pathsOf(running, query)).toEqual(paths), WAIT);
  }

  /** Looks into derived.db through a second connection. */
  function isStored(content: string): boolean {
    const store = openDerivedStore({ derivedPath });
    try {
      return store.has(sha256(content));
    } finally {
      store.close();
    }
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-start-ingestion-')));
    sourceDir = path.join(tempRoot, 'source');
    derivedPath = path.join(tempRoot, 'derived');
    fs.mkdirSync(sourceDir);
    fake = new FakeParts();
    runnings = [];
    stderr = [];
  });

  afterEach(async () => {
    for (const running of runnings) {
      try {
        await running.close();
      } catch {
        // cleanup only
      }
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('設定', () => {
    it.each([
      ['無い', () => undefined],
      ['原本ディレクトリと同じ', () => sourceDir],
      ['原本ディレクトリの中の', () => path.join(sourceDir, 'derived')],
    ] as ReadonlyArray<readonly [string, () => string | undefined]>)('F-002/AC-36 FILETTO_DERIVED_PATH が%sとき、{ ok: false, exitCode: 78 } で、名前を標準エラー出力へ書く', async (_label, value) => {
      expect(await boot({ [DERIVED]: value() })).toEqual({ ok: false, exitCode: 78 });

      expect(stderr.join('')).toContain(DERIVED);
      expect(fs.readdirSync(sourceDir)).toEqual([]);
    });

    it.each([
      ['FILETTO_CHUNK_CHARACTERS', 'abc'],
      ['FILETTO_SEARCH_WEIGHTS', '3'],
      ['FILETTO_SCAN_INTERVAL_SECONDS', '0'],
      ['FILETTO_EXTRACT_CONCURRENCY', '0'],
    ])('F-002/AC-36 %s が %j のとき、{ ok: false, exitCode: 78 } で、名前を標準エラー出力へ書く', async (variable, value) => {
      expect(await boot({ [variable]: value })).toEqual({ ok: false, exitCode: 78 });

      expect(stderr.join('')).toContain(variable);
    });
  });

  it('F-002/AC-28 準備が終わらなくても起動し、GET /api/health が応答する。準備の後、置いたファイルが見つかる', async () => {
    put('a.txt', 'apple');
    let finish!: (files: ModelFiles) => void;
    const model = new Promise<ModelFiles>((resolve) => {
      finish = resolve;
    });
    fake.prepareModel = () => model;

    const running = await bootOk();

    expect((await send(running, '/api/health')).status).toBe(200);
    expect(running.degraded).toEqual([]);
    const ingestion = ingestionOf(running);
    expect(ingestion.status().phase).toBe('preparing');

    finish({ status: 'unavailable', message: 'no model in this test' });
    await ingestion.settled();
    expect(await pathsOf(running, 'apple')).toEqual(['a.txt']);
  });

  it('F-002/AC-5 REST で消したファイルは、次の走査の後、検索に出ないが派生物は残る。復元すると、また見つかる', async () => {
    put('a.txt', 'apple');
    const running = await bootOk();
    await ingestionOf(running).settled();
    expect(await pathsOf(running, 'apple')).toEqual(['a.txt']);

    const deleted = await send(running, '/api/files?path=a.txt', 'DELETE');
    expect(deleted.status).toBe(200);
    const { id } = (await deleted.json()) as { id: string };
    await untilFound(running, 'apple', []);
    expect(await ingestionOf(running).clean()).toBe(0);
    expect(isStored('apple')).toBe(true);

    expect((await send(running, `/api/trash/${encodeURIComponent(id)}/restore`, 'POST')).status).toBe(200);
    await untilFound(running, 'apple', ['a.txt']);
  });

  it('F-002/AC-35 ゴミ箱を通らずに原本から消えたファイルの派生物は、次の走査の後に消える', async () => {
    put('a.txt', 'apple');
    put('b.txt', 'banana');
    const running = await bootOk();
    await ingestionOf(running).settled();
    expect(isStored('apple')).toBe(true);

    fs.rmSync(path.join(sourceDir, 'a.txt'));

    await vi.waitFor(() => expect(isStored('apple')).toBe(false), WAIT);
    expect(isStored('banana')).toBe(true);
  });

  it('F-002/AC-36 派生物の置き場を開けないとき、起動を続け、degraded に derived が入り、一覧の API は応答する', async () => {
    put('a.txt', 'apple');
    fs.writeFileSync(derivedPath, 'this is a file, not a directory');

    const running = await bootOk();

    expect(running.degraded).toEqual(['derived']);
    expect(running.ingestion).toBeUndefined();
    const response = await send(running, '/api/files?path=');
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('a.txt');
  });

  it('F-002/AC-42 --mcp-stdio では、取り込みを始めない', async () => {
    const running = await bootOk({}, { argv: ['--mcp-stdio'], stdio: { stdin: new PassThrough(), stdout: new PassThrough() } });

    expect(running.mode).toBe('mcp-stdio');
    expect(running.ingestion).toBeUndefined();
    expect(fake.extractorsOpened).toBe(0);
  });

  it('F-002/AC-42 ingestion: false なら、取り込みを始めない', async () => {
    const running = await bootOk({}, { ingestion: false });

    expect(running.ingestion).toBeUndefined();
    expect(running.degraded).toEqual([]);
  });

  it('F-002/AC-45 running.close() で、取り込みが止まる', async () => {
    const running = await bootOk();
    const ingestion = ingestionOf(running);
    await ingestion.settled();

    await running.close();

    expect(ingestion.status().phase).toBe('stopped');
    expect(fake.extractorsOpened).toBe(1);
    expect(fake.extractorsClosed).toBeGreaterThanOrEqual(1);
  });
});
