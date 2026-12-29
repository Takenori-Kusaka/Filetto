import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentHashOf, DerivedStoreError, openDerivedStore } from '../../src/derived/index.js';
import type { DerivedRecord } from '../../src/derived/index.js';
import type { ModelFiles } from '../../src/embed/index.js';
import type { ExtractionResult, ExtractorOptions } from '../../src/extract/index.js';
import { openFileKeys } from '../../src/files/index.js';
import { openTextIndex } from '../../src/index/index.js';
import type { Tokenizer } from '../../src/index/index.js';
import { startIngestion } from '../../src/ingest/index.js';
import type { Ingestion, IngestionParts } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';
import type { VersionStore } from '../../src/version/index.js';

const START = Date.parse('2026-03-01T12:00:00.000Z');
/** Modification time of files that were finished long before the scan */
const OLD = START - 60 * 60 * 1000;
const SCAN_INTERVAL_MS = 12_345;
/** Upper limit of every wait. Reached only when the test fails */
const LIMIT_MS = 5_000;
const WAIT = { timeout: LIMIT_MS, interval: 5 };
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const sha256 = (data: string | Uint8Array): string => contentHashOf(Buffer.from(data));

/** Words between spaces and symbols */
const tokenizer: Tokenizer = {
  versions: { tokenizer: 'words 1' },
  tokens: (text) =>
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word !== ''),
};

function textOf(content: Uint8Array, extra: { readonly status?: 'ok' | 'unreadable'; readonly usedOcr?: boolean; readonly durationMs?: number } = {}): ExtractionResult {
  return {
    status: extra.status ?? 'ok',
    segments: [{ text: Buffer.from(content).toString('utf8'), position: { kind: 'order', index: 1 } }],
    usedOcr: extra.usedOcr ?? false,
    durationMs: extra.durationMs ?? 5,
  };
}

const failure = (reason: 'timeout' | 'crashed' | 'error' | 'empty', message = `message of ${reason}`): ExtractionResult => ({ status: 'failed', reason, message, durationMs: 7 });

interface Gate<T> {
  readonly promise: Promise<T>;
  open(value: T): void;
}

function gate<T>(): Gate<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((onResolve) => {
    resolve = onResolve;
  });
  return { promise, open: resolve };
}

/** Fails when the promise takes longer than the limit. */
async function within<T>(what: string, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${LIMIT_MS} ms`)), LIMIT_MS);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Lets work that waits for nothing but the disk go on. */
async function flush(): Promise<void> {
  for (let round = 0; round < 200; round += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** One-shot timers fired by hand. */
class FakeTimers {
  waiting: { readonly id: object; readonly fn: () => void; readonly ms: number }[] = [];

  readonly setTimeout = (fn: () => void, ms: number): unknown => {
    const id = {};
    this.waiting.push({ id, fn, ms });
    return id;
  };

  readonly clearTimeout = (id: unknown): void => {
    this.waiting = this.waiting.filter((entry) => entry.id !== id);
  };

  /** Runs the scheduled scan, and returns when it has finished and the following one is scheduled. */
  async nextScan(): Promise<void> {
    const scheduled = async (): Promise<(typeof this.waiting)[number]> =>
      await vi.waitFor(() => {
        const entry = this.waiting.find((item) => item.ms === SCAN_INTERVAL_MS);
        if (entry === undefined) throw new Error('no scan is scheduled');
        return entry;
      }, WAIT);
    const entry = await scheduled();
    this.clearTimeout(entry.id);
    entry.fn();
    await scheduled();
  }
}

/** Stands for the extractor, the model files, the embedder and the tokenizer, and records what happened. */
class FakeParts {
  /** model:start, model:end, ocr:start, ocr:end, extract:<name>, save:<content> */
  readonly events: string[] = [];
  /** The names of the documents given to the extractor (without the image of the preparation) */
  readonly documents: string[] = [];
  readonly images: { readonly name: string; readonly content: Buffer }[] = [];
  readonly extractorOptions: ExtractorOptions[] = [];
  readonly modelPaths: string[] = [];
  readonly embedded: string[] = [];
  extractorsClosed = 0;
  embeddersOpened = 0;
  embeddersClosed = 0;

  prepareModel: () => ModelFiles | Promise<ModelFiles> = () => ({ status: 'ready', directory: 'nowhere', downloaded: [] });
  /** The image is small: few characters are not a failure */
  readImage: () => ExtractionResult | Promise<ExtractionResult> = () => textOf(Buffer.from('ocr'), { status: 'unreadable', usedOcr: true });
  respond: (name: string, content: Uint8Array) => ExtractionResult | Promise<ExtractionResult> = (_name, content) => textOf(content);
  onExtractorClose: () => void = () => undefined;

  readonly parts: IngestionParts = {
    openExtractor: (options) => {
      this.extractorOptions.push(options);
      return {
        versions: { extractor: 'fake 1' },
        extract: async ({ name, content }) => {
          if (name.toLowerCase().endsWith('.png')) {
            this.images.push({ name, content: Buffer.from(content) });
            this.events.push('ocr:start');
            const result = await this.readImage();
            this.events.push('ocr:end');
            return result;
          }
          this.documents.push(name);
          this.events.push(`extract:${name}`);
          return await this.respond(name, content);
        },
        close: async () => {
          this.extractorsClosed += 1;
          this.onExtractorClose();
        },
      };
    },
    ensureModelFiles: async ({ modelPath }) => {
      this.modelPaths.push(modelPath);
      this.events.push('model:start');
      const files = await this.prepareModel();
      this.events.push('model:end');
      return files;
    },
    openEmbedder: ({ manifest }) => {
      this.embeddersOpened += 1;
      // The same direction for every text: any query is as close to any chunk
      const vector = (): Float32Array => {
        const made = new Float32Array(manifest.dimensions);
        made[0] = 1;
        return made;
      };
      return {
        dimensions: manifest.dimensions,
        versions: { embedding: 'fake 1' },
        embedPassages: async (texts) => {
          this.embedded.push(...texts);
          return texts.map(vector);
        },
        embedQuery: async () => vector(),
        close: async () => {
          this.embeddersClosed += 1;
        },
      };
    },
    openTokenizer: async () => tokenizer,
  };
}

type StartOptions = Parameters<typeof startIngestion>[0];

interface Launched {
  readonly ingestion: Ingestion;
  readonly timers: FakeTimers;
  readonly log: string[];
}

const MODEL_REASON = 'model files: HTTP 503';
const unavailable = (): ModelFiles => ({ status: 'unavailable', message: MODEL_REASON });

describe('取り込みの常駐(startIngestion)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let derivedPath: string;
  let modelPath: string;
  let source: SourceRoot;
  let ledger: Ledger;
  let fake: FakeParts;
  let ingestions: Ingestion[];
  let writes: number;

  function put(relativePath: string, content: string): void {
    const target = path.join(sourceDir, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    // Every write gets its own time
    writes += 1;
    const time = new Date(OLD + writes * 1000);
    fs.utimesSync(target, time, time);
  }

  function remove(relativePath: string): void {
    fs.rmSync(path.join(sourceDir, ...relativePath.split('/')));
  }

  async function launch(parts: FakeParts = fake, extra: Partial<StartOptions> = {}): Promise<Launched> {
    const timers = new FakeTimers();
    const log: string[] = [];
    const ingestion = await within(
      'startIngestion',
      startIngestion({
        source,
        derivedPath,
        modelPath,
        extract: { concurrency: 1, timeoutMs: 60_000 },
        chunk: { characters: 400, overlap: 100 },
        weights: { text: 3, vector: 7 },
        scanIntervalMs: SCAN_INTERVAL_MS,
        log: (line) => log.push(line),
        clock: () => new Date(START),
        timers,
        parts: parts.parts,
        ...extra,
      }),
    );
    ingestions.push(ingestion);
    return { ingestion, timers, log };
  }

  async function launchSettled(parts: FakeParts = fake, extra: Partial<StartOptions> = {}): Promise<Launched> {
    const launched = await launch(parts, extra);
    await within('settled', launched.ingestion.settled());
    return launched;
  }

  /** The paths of the hits whose text has the word. (The vectors alone make every chunk a candidate.) */
  async function pathsWith({ ingestion }: Launched, word: string): Promise<string[]> {
    const { hits } = await ingestion.search.search(word);
    return hits.filter((hit) => hit.text.includes(word)).flatMap((hit) => hit.paths);
  }

  async function untilFound(launched: Launched, word: string, paths: readonly string[]): Promise<void> {
    await vi.waitFor(async () => expect(await pathsWith(launched, word)).toEqual(paths), WAIT);
  }

  /** Looks into derived.db through a second connection. */
  function stored(content: string): { readonly record: DerivedRecord | undefined; readonly indexed: boolean } {
    const store = openDerivedStore({ derivedPath });
    try {
      return { record: store.get(sha256(content)), indexed: openTextIndex({ ledger: store.ledger, tokenizer }).has(sha256(content)) };
    } finally {
      store.close();
    }
  }

  function expectStored(content: string, present: boolean): void {
    const found = stored(content);
    expect({ record: found.record !== undefined, indexed: found.indexed }).toEqual({ record: present, indexed: present });
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-service-')));
    sourceDir = path.join(tempRoot, 'source');
    derivedPath = path.join(tempRoot, 'derived');
    modelPath = path.join(tempRoot, 'models');
    fs.mkdirSync(sourceDir);
    source = await openSourceRoot(sourceDir);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });
    fake = new FakeParts();
    ingestions = [];
    writes = 0;
  });

  afterEach(async () => {
    for (const ingestion of ingestions) {
      try {
        await within('stop', ingestion.stop());
      } catch {
        // cleanup only
      }
    }
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('準備', () => {
    it.each(['モデルの取得', 'OCR の準備'] as const)('F-002/AC-28 %sが終わるまで、文書の抽出を始めず、phase は preparing。終わると running になる', async (held) => {
      put('a.txt', 'apple');
      const model = gate<ModelFiles>();
      const image = gate<ExtractionResult>();
      if (held === 'モデルの取得') fake.prepareModel = () => model.promise;
      else fake.readImage = () => image.promise;

      // Resolves although the preparation cannot finish
      const { ingestion } = await launch();
      await vi.waitFor(() => expect(fake.events).toContain(held === 'モデルの取得' ? 'model:start' : 'ocr:start'), WAIT);
      await flush();

      expect(ingestion.status().phase).toBe('preparing');
      expect(fake.documents).toEqual([]);

      model.open({ status: 'ready', directory: 'nowhere', downloaded: [] });
      image.open(textOf(Buffer.from('ocr'), { status: 'unreadable', usedOcr: true }));
      await within('settled', ingestion.settled());

      expect(ingestion.status()).toEqual({ phase: 'running', pending: 0, embedding: 'ready' });
      const first = fake.events.indexOf('extract:a.txt');
      expect(first).toBeGreaterThan(-1);
      expect(fake.events.indexOf('model:end')).toBeLessThan(first);
      expect(fake.events.indexOf('ocr:end')).toBeLessThan(first);
    });

    it('F-002/AC-28 モデルの取得が終わるまで、embedding は preparing', async () => {
      fake.prepareModel = () => new Promise(() => undefined);

      const { ingestion } = await launch();

      expect(ingestion.status().embedding).toBe('preparing');
    });

    it('F-002/AC-28 モデルのファイルをそろえ、抽出器へ PNG の画像を 1 回だけ渡す。OCR のモデルの置き場は modelPath の下', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'banana');

      await launchSettled();

      expect(fake.modelPaths).toEqual([modelPath]);
      expect(fake.images).toHaveLength(1);
      expect(fake.images[0]?.name).toMatch(/\.png$/);
      expect(fake.images[0]?.content.subarray(0, PNG_SIGNATURE.length)).toEqual(PNG_SIGNATURE);
      expect(fake.extractorOptions).toHaveLength(1);
      const relative = path.relative(modelPath, fake.extractorOptions[0]?.ocrModelPath ?? '');
      expect(relative).not.toBe('');
      expect(relative.startsWith('..') || path.isAbsolute(relative)).toBe(false);
    });

    it('F-002/AC-37 モデルを用意できないとき、理由を 1 行記録し、embedding は unavailable で、全文検索だけで見つかる', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'banana');
      fake.prepareModel = unavailable;

      const { ingestion, log } = await launchSettled();

      expect(log.filter((line) => line.includes(MODEL_REASON))).toHaveLength(1);
      expect(ingestion.status()).toEqual({ phase: 'running', pending: 0, embedding: 'unavailable' });
      expect((await ingestion.search.search('apple')).hits.map((hit) => hit.paths)).toEqual([['a.txt']]);
      expect((await ingestion.search.search('cherry')).hits).toEqual([]);
      expect(fake.embedded).toEqual([]);
    });

    it('F-002/AC-37 OCR の準備に失敗しても、そのことを記録し、取り込みを進める', async () => {
      put('a.txt', 'apple');
      fake.readImage = () => failure('crashed', 'ocr model: HTTP 503');

      const launched = await launchSettled();

      expect(launched.log.some((line) => line.includes('ocr model: HTTP 503') || line.includes('crashed'))).toBe(true);
      expect(launched.ingestion.status().phase).toBe('running');
      expect(await pathsWith(launched, 'apple')).toEqual(['a.txt']);
    });

    it('F-002/AC-36 派生物の置き場を開けなければ、DerivedStoreError', async () => {
      fs.writeFileSync(derivedPath, 'this is a file, not a directory');

      await expect(launch()).rejects.toBeInstanceOf(DerivedStoreError);
    });
  });

  describe('検索と走査', () => {
    it('F-002/AC-19 モデルが使えるとき、チャンクの埋め込みを計算し、その語を含まない問い合わせにも候補を返す', async () => {
      put('a.txt', 'apple');

      const { ingestion } = await launchSettled();

      expect(fake.embedded).toEqual(['apple']);
      expect((await ingestion.search.search('cherry')).hits.map((hit) => hit.paths)).toEqual([['a.txt']]);
    });

    it('F-002/AC-22 settled() の後、置いてあったファイルがすべて見つかり、未処理は 0 件', async () => {
      put('a.txt', 'apple');
      put('docs/b.txt', 'banana');

      const launched = await launchSettled();

      expect(await pathsWith(launched, 'apple')).toEqual(['a.txt']);
      expect(await pathsWith(launched, 'banana')).toEqual(['docs/b.txt']);
      expect((await launched.ingestion.search.search('apple')).pending).toBe(0);
    });

    it('F-002/AC-22 次の走査で、足したファイルと書き換えたファイルを反映し、ほかのファイルは処理し直さない', async () => {
      put('a.txt', 'apple');
      put('keep.txt', 'kiwi');
      const launched = await launchSettled();
      fake.documents.length = 0;

      put('a.txt', 'apricot');
      put('new.txt', 'nectarine');
      await launched.timers.nextScan();

      await untilFound(launched, 'apricot', ['a.txt']);
      await untilFound(launched, 'nectarine', ['new.txt']);
      expect(await pathsWith(launched, 'apple')).toEqual([]);
      expect(await pathsWith(launched, 'kiwi')).toEqual(['keep.txt']);
      expect([...fake.documents].sort()).toEqual(['a.txt', 'new.txt']);
    });

    it('F-002/AC-22 次の走査の後、消したファイルは検索に出ない', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'banana');
      const launched = await launchSettled();

      remove('a.txt');
      await launched.timers.nextScan();

      await vi.waitFor(async () => {
        const { hits } = await launched.ingestion.search.search('apple');
        expect(hits.flatMap((hit) => hit.paths)).not.toContain('a.txt');
      }, WAIT);
      expect(await pathsWith(launched, 'banana')).toEqual(['b.txt']);
    });

    it.each([
      ['走査', 1],
      ['処理', 2],
    ] as const)('F-002/AC-22 %sのときに 1 回だけ読めなかった原本は、次の走査で処理する', async (_label, failing) => {
      put('a.txt', 'apple');
      let reads = 0;
      const flaky: SourceRoot = {
        ...source,
        openRead: async (relativePath) => {
          reads += 1;
          if (reads === failing) throw new Error('EBUSY: resource busy or locked');
          return await source.openRead(relativePath);
        },
      };
      const launched = await launchSettled(fake, { source: flaky });
      expect(await pathsWith(launched, 'apple')).toEqual([]);

      await launched.timers.nextScan();

      await untilFound(launched, 'apple', ['a.txt']);
    });
  });

  describe('バージョンの保管', () => {
    /** Keeps the contents in memory. The first `failures` calls of save fail. */
    function memoryVersions(failures = 0): { readonly versions: VersionStore; readonly saved: string[] } {
      const saved: string[] = [];
      const records = new Map<string, { contentHash: string }[]>();
      let left = failures;
      const versions = {
        list: async (fileKey: string) => records.get(fileKey) ?? [],
        save: async (fileKey: string, content: Uint8Array) => {
          if (left > 0) {
            left -= 1;
            throw new Error('disk is full');
          }
          const text = Buffer.from(content).toString('utf8');
          const record = { contentHash: sha256(content) };
          records.set(fileKey, [...(records.get(fileKey) ?? []), record]);
          saved.push(text);
          fake.events.push(`save:${text}`);
          return record;
        },
      };
      return { versions: versions as unknown as VersionStore, saved };
    }

    it('F-002/AC-43 見つけた内容を、抽出の前に保管する。書き換えた内容も同じ', async () => {
      put('a.txt', 'apple');
      const { versions, saved } = memoryVersions();
      const launched = await launchSettled(fake, { versions, fileKeys: openFileKeys(ledger) });
      put('a.txt', 'apricot');
      await launched.timers.nextScan();
      await untilFound(launched, 'apricot', ['a.txt']);

      expect(saved).toEqual(['apple', 'apricot']);
      expect(fake.events.filter((event) => /^(save|extract):/.test(event))).toEqual(['save:apple', 'extract:a.txt', 'save:apricot', 'extract:a.txt']);
    });

    it('F-002/AC-44 保管に失敗したら、パスと理由を 1 行記録し、抽出を続け、次の走査でやり直す', async () => {
      put('docs/a.txt', 'apple');
      const { versions, saved } = memoryVersions(1);

      const launched = await launchSettled(fake, { versions, fileKeys: openFileKeys(ledger) });

      expect(saved).toEqual([]);
      expect(launched.log.filter((line) => line.includes('docs/a.txt') && line.includes('disk is full'))).toHaveLength(1);
      expect(await pathsWith(launched, 'apple')).toEqual(['docs/a.txt']);

      await launched.timers.nextScan();
      await vi.waitFor(() => expect(saved).toEqual(['apple']), WAIT);
    });
  });

  describe('処理の記録', () => {
    it('F-002/AC-38 F-002/AC-25 抽出に失敗したファイルのパスと原因の種別を記録し、ほかのファイルの処理を続ける', async () => {
      put('docs/bad.txt', 'broken');
      put('good.txt', 'grape');
      fake.respond = (name, content) => (name === 'bad.txt' ? failure('timeout') : textOf(content));

      const launched = await launchSettled();

      expect(launched.log.filter((line) => line.includes('docs/bad.txt') && line.includes('timeout'))).toHaveLength(1);
      expect(await pathsWith(launched, 'broken')).toEqual([]);
      expect(await pathsWith(launched, 'grape')).toEqual(['good.txt']);
    });

    it('F-002/AC-25 監査ログ: 1 件ごとに 1 行、パスと所要時間を含み、状態と OCR の有無で内容が変わる', async () => {
      // Differs from the first file in one respect each
      put('plain.txt', 'one');
      put('ocr.txt', 'two');
      put('unreadable.txt', 'three');
      fake.respond = (name, content) =>
        textOf(content, { durationMs: 4321, usedOcr: name === 'ocr.txt', status: name === 'unreadable.txt' ? 'unreadable' : 'ok' });

      const { log } = await launchSettled();

      // 4321 ms, 4,321 ms, 4.321 s or 4.3 s
      const lineOf = (target: string): string => {
        const lines = log.filter((line) => line.includes(target) && /4[.,]?3(21)?/.test(line));
        expect(lines).toHaveLength(1);
        return (lines[0] ?? '').replaceAll(target, '<path>');
      };
      const plain = lineOf('plain.txt');
      expect(lineOf('ocr.txt')).not.toBe(plain);
      expect(lineOf('unreadable.txt')).not.toBe(plain);
    });

    it('F-002/AC-25 記録に本文の文字を出さない。1 回の記録は改行を含まない', async () => {
      put('good.txt', 'confidential-grape\nsecond confidential line');
      put('bad.txt', 'confidential-broken');
      fake.respond = (name, content) => (name === 'bad.txt' ? failure('error') : textOf(content));

      const { log } = await launchSettled();

      expect(log.some((line) => line.includes('good.txt'))).toBe(true);
      expect(log.filter((line) => line.includes('confidential'))).toEqual([]);
      expect(log.filter((line) => /[\r\n]/.test(line))).toEqual([]);
    });
  });

  describe('派生物の後始末', () => {
    it('F-002/AC-35 走査で消えたと分かった内容と、書き換えの前の内容の派生物を消す(検索にも derived.db にも残らない)', async () => {
      put('gone.txt', 'grape');
      put('changed.txt', 'apple');
      put('keep.txt', 'kiwi');
      const launched = await launchSettled(fake, { trashed: { hashes: async () => new Set() } });
      expectStored('grape', true);
      expectStored('apple', true);

      remove('gone.txt');
      put('changed.txt', 'apricot');
      await launched.timers.nextScan();

      await vi.waitFor(() => {
        expectStored('grape', false);
        expectStored('apple', false);
      }, WAIT);
      await untilFound(launched, 'apricot', ['changed.txt']);
      expect(await pathsWith(launched, 'grape')).toEqual([]);
      expectStored('kiwi', true);
    });

    it('F-002/AC-35 ゴミ箱に在る内容は残し、ゴミ箱から無くなった後の clean() で消して、消した数を返す', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'banana');
      put('keep.txt', 'kiwi');
      let trashed = new Set([sha256('apple'), sha256('banana')]);
      const launched = await launchSettled(fake, { trashed: { hashes: async () => trashed } });
      remove('a.txt');
      remove('b.txt');
      await launched.timers.nextScan();

      expect(await launched.ingestion.clean()).toBe(0);
      expectStored('apple', true);
      expectStored('banana', true);

      trashed = new Set();
      expect(await launched.ingestion.clean()).toBe(2);
      expectStored('apple', false);
      expectStored('banana', false);
      expectStored('kiwi', true);
      expect(await launched.ingestion.clean()).toBe(0);
    });

    it('F-002/AC-35 trashed を渡さないときは、走査でも clean() でも消さない', async () => {
      put('a.txt', 'apple');
      const launched = await launchSettled();
      remove('a.txt');
      await launched.timers.nextScan();

      expect(await launched.ingestion.clean()).toBe(0);

      expectStored('apple', true);
      expect(await pathsWith(launched, 'apple')).toEqual([]);
    });
  });

  describe('停止と再開', () => {
    it.each([
      ['終わらない', false],
      // What the real extractor does when its process is killed
      ['閉じると失敗を返す', true],
    ] as const)('F-002/AC-45 %s抽出の途中で stop() しても 5 秒以内に終わり、その 1 件を失敗と記録せず、次の起動で処理する', async (_label, failsOnClose) => {
      put('a.txt', 'apple');
      const hanging = gate<ExtractionResult>();
      fake.respond = () => hanging.promise;
      if (failsOnClose) fake.onExtractorClose = () => hanging.open(failure('crashed'));
      const { ingestion } = await launch();
      await vi.waitFor(() => expect(fake.documents).toEqual(['a.txt']), WAIT);

      await within('stop', ingestion.stop());
      await flush();

      expect(ingestion.status().phase).toBe('stopped');
      expect(fake.extractorsClosed).toBeGreaterThanOrEqual(1);
      expect(fake.embeddersOpened).toBe(1);
      expect(fake.embeddersClosed).toBeGreaterThanOrEqual(1);
      expect(stored('apple').record).toBeUndefined();

      const second = new FakeParts();
      const relaunched = await launchSettled(second);
      expect(second.documents).toEqual(['a.txt']);
      expect(await pathsWith(relaunched, 'apple')).toEqual(['a.txt']);
    });

    it.each(['モデルの取得', 'OCR の準備'] as const)('F-002/AC-45 %sの途中で stop() しても 5 秒以内に終わり、文書を処理せず、開いたものを閉じ、次の起動で処理する', async (held) => {
      put('a.txt', 'apple');
      const model = gate<ModelFiles>();
      const image = gate<ExtractionResult>();
      if (held === 'モデルの取得') fake.prepareModel = () => model.promise;
      else fake.readImage = () => image.promise;
      const { ingestion } = await launch();
      await vi.waitFor(() => expect(fake.events).toContain(held === 'モデルの取得' ? 'model:start' : 'ocr:start'), WAIT);

      await within('stop', ingestion.stop());
      // The preparation ends after the stop
      model.open({ status: 'ready', directory: 'nowhere', downloaded: [] });
      image.open(textOf(Buffer.from('ocr'), { status: 'unreadable', usedOcr: true }));
      await flush();

      expect(ingestion.status().phase).toBe('stopped');
      expect(fake.documents).toEqual([]);
      expect(fake.extractorsClosed).toBeGreaterThanOrEqual(fake.extractorOptions.length);
      expect(fake.embeddersClosed).toBeGreaterThanOrEqual(fake.embeddersOpened);

      const second = new FakeParts();
      const relaunched = await launchSettled(second);
      expect(second.documents).toEqual(['a.txt']);
      expect(await pathsWith(relaunched, 'apple')).toEqual(['a.txt']);
    });

    it('F-002/AC-45 処理済みの文書は、2 回目の起動で抽出し直さない。止まっている間に足したものだけを処理する', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'banana');
      const first = await launchSettled();
      await within('stop', first.ingestion.stop());
      put('c.txt', 'cherry');

      const second = new FakeParts();
      const relaunched = await launchSettled(second);

      expect(second.documents).toEqual(['c.txt']);
      expect(await pathsWith(relaunched, 'apple')).toEqual(['a.txt']);
      expect(await pathsWith(relaunched, 'cherry')).toEqual(['c.txt']);
    });

    it('F-002/AC-45 準備が終わる前でも、前の起動で処理した文書が全文検索で見つかる', async () => {
      put('a.txt', 'apple');
      const first = await launchSettled();
      await within('stop', first.ingestion.stop());

      const second = new FakeParts();
      second.prepareModel = () => new Promise(() => undefined);
      const relaunched = await launch(second);

      expect(relaunched.ingestion.status().phase).toBe('preparing');
      expect(await within('search', pathsWith(relaunched, 'apple'))).toEqual(['a.txt']);
    });
  });
});
