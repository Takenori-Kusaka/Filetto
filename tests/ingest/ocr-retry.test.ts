import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contentHashOf, openDerivedStore } from '../../src/derived/index.js';
import type { DerivedStore } from '../../src/derived/index.js';
import type { ExtractionResult } from '../../src/extract/index.js';
import { openConfusableDetector, openGlyphNormalizer } from '../../src/glyph/index.js';
import { openTextIndex } from '../../src/index/index.js';
import type { TextIndex, Tokenizer } from '../../src/index/index.js';
import { openCatalog, openPipeline, startIngestion } from '../../src/ingest/index.js';
import type { Catalog, Ingestion } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

const START = Date.parse('2026-03-01T12:00:00.000Z');
/** Modification time of files that were finished long before the scan */
const OLD = START - 60 * 60 * 1000;
/** Upper limit of every wait. Reached only when the test fails */
const LIMIT_MS = 5_000;

const tokenizer: Tokenizer = {
  versions: { tokenizer: 'words 1' },
  tokens: (text) =>
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word !== ''),
};

type Respond = (name: string, content: Uint8Array) => ExtractionResult;

const read: Respond = (_name, content) => ({
  status: 'ok',
  segments: [{ text: Buffer.from(content).toString('utf8'), position: { kind: 'order', index: 1 } }],
  usedOcr: true,
  durationMs: 5,
});
const failure = (reason: 'timeout' | 'crashed' | 'error' | 'empty'): ExtractionResult => ({ status: 'failed', reason, message: `message of ${reason}`, durationMs: 7 });
const unreadable: ExtractionResult = { status: 'unreadable', segments: [], usedOcr: true, durationMs: 5 };

/** The outcomes that a document without OCR can end in */
const OUTCOMES: readonly (readonly [string, ExtractionResult])[] = [
  ['失敗(error)', failure('error')],
  ['失敗(empty)', failure('empty')],
  ['失敗(timeout)', failure('timeout')],
  ['失敗(crashed)', failure('crashed')],
  ['読み取れない', unreadable],
];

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

describe('OCR の準備に失敗した起動の後のやり直し', () => {
  let tempRoot: string;
  let sourceDir: string;
  let source: SourceRoot;

  function put(name: string, content: string): void {
    const target = path.join(sourceDir, name);
    fs.writeFileSync(target, content);
    fs.utimesSync(target, new Date(OLD), new Date(OLD));
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-ocr-retry-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(sourceDir);
    source = await openSourceRoot(sourceDir);
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('取り込みの全体の起動(startIngestion)', () => {
    let running: Ingestion | undefined;

    async function stop(): Promise<void> {
      const ingestion = running;
      running = undefined;
      if (ingestion !== undefined) await within('stop', ingestion.stop());
    }

    /** Stops the running ingestion, starts another, and waits for it. Returns the documents given to the extractor. */
    async function restart(ocr: 'ready' | 'broken', respond: Respond): Promise<{ readonly ingestion: Ingestion; readonly documents: readonly string[] }> {
      await stop();
      const documents: string[] = [];
      const ingestion = await within(
        'startIngestion',
        startIngestion({
          source,
          derivedPath: path.join(tempRoot, 'derived'),
          modelPath: path.join(tempRoot, 'models'),
          extract: { concurrency: 1, timeoutMs: 60_000 },
          chunk: { characters: 400, overlap: 100 },
          weights: { text: 3, vector: 7 },
          scanIntervalMs: 12_345,
          log: () => undefined,
          clock: () => new Date(START),
          timers: { setTimeout: () => ({}), clearTimeout: () => undefined },
          parts: {
            openExtractor: () => ({
              versions: { extractor: 'fake 1' },
              extract: async ({ name, content }) => {
                // The only PNG is the image of the preparation. It is small: few characters are not a failure
                if (name.toLowerCase().endsWith('.png')) return ocr === 'ready' ? unreadable : failure('error');
                documents.push(name);
                return respond(name, content);
              },
              close: async () => undefined,
            }),
            // Full-text search only: every hit has the word
            ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model' }),
            openTokenizer: async () => tokenizer,
          },
        }),
      );
      running = ingestion;
      await within('settled', ingestion.settled());
      return { ingestion, documents };
    }

    async function pathsOf(ingestion: Ingestion, word: string): Promise<string[]> {
      return (await ingestion.search.search(word)).hits.flatMap((hit) => hit.paths);
    }

    afterEach(stop);

    it.each(OUTCOMES)('F-002/AC-37・AC-38 準備に失敗した起動で%sになった文書は、準備に成功した次の起動で抽出し直し、検索に出て、未処理から消える', async (_label, outcome) => {
      put('scan.pdf', 'apple');
      const broken = await restart('broken', () => outcome);
      expect(broken.documents).toEqual(['scan.pdf']);
      expect(broken.ingestion.status().phase).toBe('running');
      expect(await pathsOf(broken.ingestion, 'apple')).toEqual([]);
      if (outcome.status === 'failed') expect(broken.ingestion.unprocessed()).toEqual([{ path: 'scan.pdf', reason: outcome.reason }]);

      const ready = await restart('ready', read);

      expect(ready.documents).toEqual(['scan.pdf']);
      expect(await pathsOf(ready.ingestion, 'apple')).toEqual(['scan.pdf']);
      expect(ready.ingestion.unprocessed()).toEqual([]);
      expect((await restart('ready', read)).documents).toEqual([]);
    });

    it.each(OUTCOMES)('F-002/AC-37・AC-38 %sの後、準備に失敗した起動が続く間は抽出し直さず、成功した起動で抽出し直す', async (_label, outcome) => {
      put('scan.pdf', 'apple');
      await restart('broken', () => outcome);

      expect((await restart('broken', read)).documents).toEqual([]);
      expect((await restart('broken', read)).documents).toEqual([]);

      const ready = await restart('ready', read);
      expect(ready.documents).toEqual(['scan.pdf']);
      expect(await pathsOf(ready.ingestion, 'apple')).toEqual(['scan.pdf']);
      expect(ready.ingestion.unprocessed()).toEqual([]);
    });

    it('F-002/AC-37 準備に失敗した起動でも、成功した文書と対応しない形式の文書は、次の起動で抽出し直さない', async () => {
      put('a.txt', 'apple');
      put('b.zip', 'archive');
      put('scan.pdf', 'banana');
      const broken = await restart('broken', (name, content) => {
        if (name === 'b.zip') return { status: 'unsupported' };
        return name === 'scan.pdf' ? failure('error') : read(name, content);
      });
      expect([...broken.documents].sort()).toEqual(['a.txt', 'b.zip', 'scan.pdf']);
      expect(await pathsOf(broken.ingestion, 'apple')).toEqual(['a.txt']);

      const ready = await restart('ready', read);

      expect(ready.documents).toEqual(['scan.pdf']);
      expect(await pathsOf(ready.ingestion, 'apple')).toEqual(['a.txt']);
    });

    it.each([
      ['失敗(error)', failure('error')],
      ['失敗(empty)', failure('empty')],
      ['読み取れない', unreadable],
    ] as const)('F-002/AC-38 準備に成功した起動で%sになった文書は、その後の起動で抽出し直さない(間に準備の失敗が在っても)', async (_label, outcome) => {
      put('scan.pdf', 'apple');
      expect((await restart('ready', () => outcome)).documents).toEqual(['scan.pdf']);

      for (const ocr of ['ready', 'broken', 'ready'] as const) expect((await restart(ocr, read)).documents).toEqual([]);
    });

    it.each(['timeout', 'crashed'] as const)('F-002/AC-38 準備に成功した起動での %s は、次の起動で 1 回だけ抽出し直す', async (reason) => {
      put('scan.pdf', 'apple');
      await restart('ready', () => failure(reason));

      expect((await restart('ready', () => failure(reason))).documents).toEqual(['scan.pdf']);
      expect((await restart('ready', read)).documents).toEqual([]);
    });

    it('F-002/AC-38 準備に成功した起動でやり直しても error なら、その後の起動では抽出し直さない', async () => {
      put('scan.pdf', 'apple');
      await restart('broken', () => failure('error'));

      const ready = await restart('ready', () => failure('error'));
      expect(ready.documents).toEqual(['scan.pdf']);
      expect(ready.ingestion.unprocessed()).toEqual([{ path: 'scan.pdf', reason: 'error' }]);

      expect((await restart('ready', read)).documents).toEqual([]);
    });
  });

  describe('列から取り出して索引へ入れる(openPipeline の ocrReady)', () => {
    let ledger: Ledger;
    let catalog: Catalog;
    let derived: DerivedStore;
    let textIndex: TextIndex;

    /** Opens a pipeline as a start does: refresh, then everything in the queue. */
    async function run(ocrReady: boolean | undefined, respond: Respond): Promise<{ readonly refreshed: number; readonly extracted: readonly string[] }> {
      const extracted: string[] = [];
      const pipeline = openPipeline({
        catalog,
        source,
        derived,
        extractor: {
          versions: { extractor: 'fake 1' },
          extract: async ({ name, content }) => {
            extracted.push(name);
            return respond(name, content);
          },
        },
        glyphs: openGlyphNormalizer(),
        confusables: openConfusableDetector(),
        tokenizer,
        textIndex,
        chunk: { characters: 40, overlap: 10 },
        ...(ocrReady === undefined ? {} : { ocrReady }),
      });
      const refreshed = pipeline.refresh();
      await pipeline.drain();
      return { refreshed, extracted };
    }

    beforeEach(() => {
      ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });
      catalog = openCatalog({ source, ledger, clock: () => new Date(START) });
      derived = openDerivedStore({ derivedPath: path.join(tempRoot, 'derived') });
      textIndex = openTextIndex({ ledger: derived.ledger, tokenizer });
    });

    // Runs before the outer afterEach, which removes the directory
    afterEach(() => {
      derived.close();
      ledger.close();
    });

    it.each(OUTCOMES)('F-002/AC-37・AC-38 ocrReady: false の%sは、false の refresh では戻らず、true の refresh で 1 回戻る', async (_label, outcome) => {
      put('scan.pdf', 'apple');
      await catalog.scan();
      expect((await run(false, () => outcome)).extracted).toEqual(['scan.pdf']);

      expect(await run(false, read)).toEqual({ refreshed: 0, extracted: [] });
      expect(await run(true, read)).toEqual({ refreshed: 1, extracted: ['scan.pdf'] });

      expect(derived.get(contentHashOf(Buffer.from('apple')))?.status).toBe('ok');
      expect(textIndex.has(contentHashOf(Buffer.from('apple')))).toBe(true);
      expect(await run(true, read)).toEqual({ refreshed: 0, extracted: [] });
    });

    it('F-002/AC-37 ocrReady の既定は true: false のときの失敗を戻し、既定のときの失敗は戻さない', async () => {
      put('scan.pdf', 'apple');
      await catalog.scan();
      await run(false, () => failure('error'));

      expect(await run(undefined, () => failure('error'))).toEqual({ refreshed: 1, extracted: ['scan.pdf'] });
      expect(await run(true, read)).toEqual({ refreshed: 0, extracted: [] });
    });

    it('F-002/AC-37 ocrReady: false でも、ok と unsupported は true の refresh で戻らない', async () => {
      put('a.txt', 'apple');
      put('b.zip', 'archive');
      await catalog.scan();
      await run(false, (name, content) => (name === 'b.zip' ? { status: 'unsupported' } : read(name, content)));

      expect(await run(true, read)).toEqual({ refreshed: 0, extracted: [] });
    });

    it('F-002/AC-38 true で時間切れになり、false のやり直しでも失敗した文書は、次の true の refresh で戻る', async () => {
      put('scan.pdf', 'apple');
      await catalog.scan();
      await run(true, () => failure('timeout'));
      expect((await run(false, () => failure('timeout'))).extracted).toEqual(['scan.pdf']);

      expect(await run(false, read)).toEqual({ refreshed: 0, extracted: [] });
      expect(await run(true, read)).toEqual({ refreshed: 1, extracted: ['scan.pdf'] });
    });
  });
});
