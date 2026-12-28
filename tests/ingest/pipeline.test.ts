import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contentHashOf, openDerivedStore } from '../../src/derived/index.js';
import type { DerivedRecord, DerivedStore, Segment } from '../../src/derived/index.js';
import type { ExtractionResult } from '../../src/extract/index.js';
import { openConfusableDetector, openGlyphNormalizer } from '../../src/glyph/index.js';
import { openHybridSearch, openTextIndex, openVectorIndex, toChunks } from '../../src/index/index.js';
import type { TextIndex, VectorIndex } from '../../src/index/index.js';
import { openCatalog, openDocumentSearch, openPipeline } from '../../src/ingest/index.js';
import type { Catalog, Pipeline, ProcessedReport } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

const START = Date.parse('2026-03-01T12:00:00.000Z');
/** Modification time of files that were finished long before the scan */
const OLD = START - 60 * 60 * 1000;
const CHUNK = { characters: 40, overlap: 10 };
/** Not in CP932, and there is no Japanese form to replace it with */
const TSUCHI_YOSHI = '\u{20BB7}';
const CYRILLIC_A = '\u0430';

const glyphs = openGlyphNormalizer();
const confusables = openConfusableDetector();

const sha256 = (data: string | Uint8Array): string => contentHashOf(Buffer.from(data));

/** A vector of length 1 that depends on the text only */
function vectorOf(text: string): Float32Array {
  let sum = 0;
  for (const char of text) sum = (sum * 31 + (char.codePointAt(0) ?? 0)) % 997;
  const angle = (sum / 997) * Math.PI;
  return Float32Array.from([Math.cos(angle), Math.sin(angle)]);
}

/** One segment for each line of the content */
function readLines(content: Uint8Array, status: 'ok' | 'unreadable' = 'ok'): ExtractionResult {
  const segments = Buffer.from(content)
    .toString('utf8')
    .split('\n')
    .map((text, i) => ({ text, position: { kind: 'order', index: i + 1 } }));
  return { status, segments, usedOcr: false, durationMs: 5 };
}

const failure = (reason: 'timeout' | 'crashed' | 'error' | 'empty'): ExtractionResult => ({ status: 'failed', reason, message: `message of ${reason}`, durationMs: 7 });

interface OpenOptions {
  readonly extractorVersion?: string;
  readonly glyphVersion?: string;
  readonly tokenizerVersion?: string;
  readonly chunk?: { readonly characters: number; readonly overlap: number };
  readonly textIndex?: TextIndex;
  /** null: the model is not available */
  readonly vectorIndex?: VectorIndex | null;
}

describe('列から取り出して索引へ入れる(openPipeline)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledger: Ledger;
  let source: SourceRoot;
  let catalog: Catalog;
  let derived: DerivedStore;
  let textIndex: TextIndex;
  let vectorIndex: VectorIndex;
  /** What the extractor received, in order */
  let extracted: { name: string; content: Buffer }[];
  /** What the extractor answers */
  let respond: (name: string, content: Uint8Array) => ExtractionResult | Promise<ExtractionResult>;
  /** Replaces the reading of one path; undefined falls back to the real file */
  let intercept: (relativePath: string) => Promise<Readable> | undefined;
  /** The texts passed to embedPassages, in order */
  let embedded: string[];
  let embeddingFails: boolean;

  function put(relativePath: string, content: string | Uint8Array): void {
    const target = path.join(sourceDir, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.utimesSync(target, new Date(OLD), new Date(OLD));
  }

  function remove(relativePath: string): void {
    fs.rmSync(path.join(sourceDir, ...relativePath.split('/')));
  }

  function open(options: OpenOptions = {}): Pipeline {
    const index = options.vectorIndex === undefined ? vectorIndex : options.vectorIndex;
    return openPipeline({
      catalog,
      source,
      derived,
      extractor: {
        versions: { extractor: options.extractorVersion ?? 'extractor 1' },
        extract: async ({ name, content }: { readonly name: string; readonly content: Uint8Array }): Promise<ExtractionResult> => {
          extracted.push({ name, content: Buffer.from(content) });
          return respond(name, content);
        },
      },
      glyphs: options.glyphVersion === undefined ? glyphs : { ...glyphs, versions: { glyph: options.glyphVersion } },
      confusables,
      tokenizer: { versions: { tokenizer: options.tokenizerVersion ?? 'spaces 1' } },
      textIndex: options.textIndex ?? textIndex,
      ...(index === null
        ? {}
        : {
            vectors: {
              index,
              embedder: {
                versions: { embedder: 'embedder 1' },
                embedPassages: async (texts: readonly string[]): Promise<readonly Float32Array[]> => {
                  if (embeddingFails) throw new Error('the embedder is broken');
                  embedded.push(...texts);
                  return texts.map(vectorOf);
                },
              },
            },
          }),
      chunk: options.chunk ?? CHUNK,
    });
  }

  function recordOf(content: string | Uint8Array): DerivedRecord {
    const record = derived.get(sha256(content));
    if (record === undefined) throw new Error('nothing was stored');
    return record;
  }

  async function drain(pipeline: Pipeline): Promise<ProcessedReport[]> {
    const reports: ProcessedReport[] = [];
    await pipeline.drain((report: ProcessedReport) => {
      reports.push(report);
    });
    return reports;
  }

  /** Processes everything in the source with a pipeline of its own. */
  async function processAll(options: OpenOptions = {}): Promise<ProcessedReport[]> {
    await catalog.scan();
    return drain(open(options));
  }

  /** A text index whose add throws as long as the function says so */
  function failingIndex(fails: () => boolean): TextIndex {
    return {
      ...textIndex,
      add: (contentHash, chunks) => {
        if (fails()) throw new Error('the index is broken');
        textIndex.add(contentHash, chunks);
      },
    };
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-pipeline-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(sourceDir);
    intercept = () => undefined;
    const real = await openSourceRoot(sourceDir);
    source = { ...real, openRead: (relativePath) => intercept(relativePath) ?? real.openRead(relativePath) };
    ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });
    catalog = openCatalog({ source, ledger, clock: () => new Date(START) });
    derived = openDerivedStore({ derivedPath: path.join(tempRoot, 'derived') });
    const tokenizer = { tokens: (text: string) => text.split(/\s+/).filter((word) => word !== ''), versions: { tokenizer: 'spaces 1' } };
    textIndex = openTextIndex({ ledger: derived.ledger, tokenizer });
    vectorIndex = openVectorIndex({ ledger: derived.ledger, dimensions: 2, model: 'model 1' });
    extracted = [];
    embedded = [];
    embeddingFails = false;
    respond = (_name, content) => readLines(content);
  });

  afterEach(() => {
    derived.close();
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[1] 1 件の処理', () => {
    it('F-002/AC-22 列が空なら undefined を返す', async () => {
      expect(await open().processNext()).toBeUndefined();
    });

    it('F-002/AC-22 抽出器に、原本のファイルの名前と、原本と同じバイト列が渡る', async () => {
      const content = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7) % 256);
      put('資料/報告書 2026.pdf', content);
      respond = () => readLines(Buffer.from('本文'));
      await catalog.scan();

      await open().processNext();

      expect(extracted.map((call) => call.name)).toEqual(['報告書 2026.pdf']);
      expect(extracted[0]?.content.equals(content)).toBe(true);
    });

    it('F-002/AC-22 字形を直した segments が、位置・continues を保って保存され、列から外れて ok の報告が返る', async () => {
      put('docs/a.pdf', 'the original');
      put('b.txt', 'waiting');
      respond = () => ({
        status: 'ok',
        segments: [
          { text: '资料 の 规格', position: { kind: 'page', page: 1, box: [1, 2, 3, 4] } },
          { text: '续き', position: { kind: 'page', page: 2, box: [5, 6, 7, 8] }, continues: true },
          { text: '位置 なし', position: null },
        ],
        usedOcr: true,
        durationMs: 12,
      });
      await catalog.scan();
      catalog.complete(sha256('waiting'));

      const report = await open().processNext();

      expect(report).toMatchObject({ contentHash: sha256('the original'), path: 'docs/a.pdf', status: 'ok', usedOcr: true });
      expect(report?.reason).toBeUndefined();
      expect(report?.durationMs).toBeGreaterThanOrEqual(0);
      const record = recordOf('the original');
      expect(record.status).toBe('ok');
      expect(record.versions).toMatchObject({ extractor: 'extractor 1', ...glyphs.versions, tokenizer: 'spaces 1' });
      expect(record.segments).toEqual([
        { text: '資料 の 規格', position: { kind: 'page', page: 1, box: [1, 2, 3, 4] } },
        { text: '続き', position: { kind: 'page', page: 2, box: [5, 6, 7, 8] }, continues: true },
        { text: '位置 なし', position: null },
      ]);
      expect(catalog.isPending('docs/a.pdf')).toBe(false);
      expect(catalog.next()).toBeUndefined();
    });

    it('F-002/AC-18 字形を直した文のチャンクが全文検索の索引に入り、直した字で見つかる', async () => {
      const lines = Array.from({ length: 6 }, (_, i) => `第${i} 资料 の 本文 です 番号 ${i}`);
      put('a.txt', lines.join('\n'));
      await processAll();

      const contentHash = sha256(lines.join('\n'));
      const segments: Segment[] = lines.map((line, i) => ({ text: line.replace('资', '資'), position: { kind: 'order', index: i + 1 } }));
      const chunks = toChunks(segments, CHUNK);
      expect(chunks.length).toBeGreaterThan(2);
      for (const chunk of chunks) expect(textIndex.chunk(contentHash, chunk.ordinal)).toEqual({ text: chunk.text, positions: chunk.positions });
      expect(textIndex.chunk(contentHash, chunks.length)).toBeUndefined();
      expect(textIndex.search('資料')[0]?.contentHash).toBe(contentHash);
      expect(textIndex.search('资料')).toEqual([]);
    });

    it('F-002/AC-19 チャンクの text が ordinal の順で embedPassages に渡り、そのベクトルが同じ ordinal で索引に入る', async () => {
      const content = Array.from({ length: 6 }, (_, i) => `第${i} 資料 の 本文 です 番号 ${i}`).join('\n');
      put('a.txt', content);
      await processAll();

      const chunks = toChunks(recordOf(content).segments, CHUNK);
      expect(chunks.length).toBeGreaterThan(2);
      expect(embedded).toEqual(chunks.map((chunk) => chunk.text));
      for (const chunk of chunks) {
        const hits = vectorIndex.search(vectorOf(chunk.text));
        expect(hits).toHaveLength(chunks.length);
        expect(hits.find((hit) => hit.ordinal === chunk.ordinal)?.score).toBeCloseTo(1, 5);
      }
    });
  });

  describe('[2] 処理の記録', () => {
    it('F-002/AC-16・AC-13-2 字形・紛らわしい文字・OCR・所要の記録が、全 segments を合わせた数で残る', async () => {
      put('a.pdf', 'the original');
      respond = () => ({
        status: 'ok',
        segments: [
          { text: `资料 ${TSUCHI_YOSHI}野家 ${CYRILLIC_A}`, position: null },
          { text: `资格 资金 ${TSUCHI_YOSHI} ${CYRILLIC_A}${CYRILLIC_A}`, position: null },
        ],
        usedOcr: true,
        durationMs: 12,
      });
      await processAll();

      const { notes } = recordOf('the original');
      expect(notes['glyph']).toEqual({ replaced: [{ from: '资', to: '資', count: 3 }], remaining: [{ char: TSUCHI_YOSHI, count: 2 }] });
      expect(notes['confusables']).toEqual([{ char: CYRILLIC_A, count: 3 }]);
      expect(notes['usedOcr']).toBe(true);
      expect(notes['durationMs']).toEqual(expect.any(Number));
    });

    it('F-002/AC-16・AC-13-2 当たる文字が無ければ、空の記録が残る', async () => {
      put('a.txt', '契約 の 期限');
      await processAll();

      expect(recordOf('契約 の 期限').notes).toMatchObject({ glyph: { replaced: [], remaining: [] }, confusables: [], usedOcr: false });
    });
  });

  describe('[3] 抽出の結果ごとの扱い', () => {
    it.each(['timeout', 'crashed', 'error', 'empty'] as const)(
      'F-002/AC-25・AC-38 抽出の失敗(%s)は原因とともに残り、索引には入らず、次の 1 件へ進める',
      async (reason) => {
        put('a.pdf', 'broken');
        put('b.txt', '契約');
        respond = (name, content) => (name === 'a.pdf' ? failure(reason) : readLines(content));
        await catalog.scan();
        const pipeline = open();

        expect(await pipeline.processNext()).toMatchObject({ contentHash: sha256('broken'), path: 'a.pdf', status: 'failed', reason });

        const record = recordOf('broken');
        expect(record.status).toBe('failed');
        expect(record.segments).toEqual([]);
        expect(record.notes).toMatchObject({ reason, message: `message of ${reason}` });
        expect(textIndex.has(sha256('broken'))).toBe(false);
        expect(vectorIndex.has(sha256('broken'))).toBe(false);
        expect(catalog.isPending('a.pdf')).toBe(false);
        expect(await pipeline.processNext()).toMatchObject({ path: 'b.txt', status: 'ok' });
        expect(await pipeline.processNext()).toBeUndefined();
      },
    );

    it('F-002/AC-39 対象外の形式は unsupported で残り、索引に入らず、列から外れる', async () => {
      put('a.zip', 'archive');
      respond = () => ({ status: 'unsupported' });

      expect(await processAll()).toMatchObject([{ contentHash: sha256('archive'), path: 'a.zip', status: 'unsupported' }]);

      expect(recordOf('archive')).toMatchObject({ status: 'unsupported', segments: [] });
      expect(textIndex.has(sha256('archive'))).toBe(false);
      expect(vectorIndex.has(sha256('archive'))).toBe(false);
      expect(catalog.pendingCount()).toBe(0);
    });

    it('F-002/AC-25 読み取れなかったものは unreadable で残り、文字が在れば索引にも入る', async () => {
      put('a.png', '契約 少し');
      respond = (_name, content) => readLines(content, 'unreadable');

      expect(await processAll()).toMatchObject([{ path: 'a.png', status: 'unreadable' }]);

      expect(recordOf('契約 少し')).toMatchObject({ status: 'unreadable', segments: [{ text: '契約 少し' }] });
      expect(textIndex.search('契約').map((hit) => hit.contentHash)).toEqual([sha256('契約 少し')]);
      expect(vectorIndex.has(sha256('契約 少し'))).toBe(true);
      expect(catalog.pendingCount()).toBe(0);
    });
  });

  describe('[4] 原本を読めない・走査の後に変わった', () => {
    const cases: readonly (readonly [string, () => void])[] = [
      ['消えていた', () => remove('a.txt')],
      ['書き換えられていた', () => put('a.txt', '契約 の 新しい 内容')],
      ['開けない', () => (intercept = () => Promise.reject(new Error('EACCES')))],
      [
        '読む途中で失敗する',
        () =>
          (intercept = () =>
            Promise.resolve(
              Readable.from(
                (function* () {
                  yield Buffer.from('契');
                  throw new Error('EIO');
                })(),
              ),
            )),
      ],
    ];

    it.each(cases)('F-002/AC-22 %s ときは unreadable-source の報告を返して列から外し、何も書かない', async (_label, change) => {
      put('a.txt', '契約 前');
      await catalog.scan();
      change();
      const pipeline = open();

      expect(await pipeline.processNext()).toMatchObject({ contentHash: sha256('契約 前'), path: 'a.txt', status: 'failed', reason: 'unreadable-source' });

      expect(derived.hashes()).toEqual([]);
      expect(textIndex.search('契約')).toEqual([]);
      expect(catalog.next()).toBeUndefined();
      expect(await pipeline.processNext()).toBeUndefined();
    });

    it('F-002/AC-22 次の走査が新しい内容を見つければ、それを処理する', async () => {
      put('a.txt', '契約 前');
      await catalog.scan();
      put('a.txt', '契約 の 新しい 内容');
      const pipeline = open();
      await pipeline.processNext();

      await catalog.scan();

      expect(await pipeline.processNext()).toMatchObject({ contentHash: sha256('契約 の 新しい 内容'), path: 'a.txt', status: 'ok' });
      expect(derived.hashes()).toEqual([sha256('契約 の 新しい 内容')]);
      expect(textIndex.has(sha256('契約 の 新しい 内容'))).toBe(true);
    });
  });

  describe('[5] 埋め込みを使えないとき', () => {
    it('F-002/AC-37 vectors が無ければ全文検索の索引だけに入れて ok にし、notes.embedding は missing', async () => {
      put('a.txt', '契約');

      expect(await processAll({ vectorIndex: null })).toMatchObject([{ path: 'a.txt', status: 'ok' }]);

      expect(recordOf('契約')).toMatchObject({ status: 'ok', notes: { embedding: 'missing' } });
      expect(textIndex.has(sha256('契約'))).toBe(true);
      expect(vectorIndex.has(sha256('契約'))).toBe(false);
      expect(catalog.pendingCount()).toBe(0);
    });

    it('F-002/AC-37 embedPassages が失敗しても、全文検索の索引に入れて ok にし、notes.embedding は missing', async () => {
      put('a.txt', '契約');
      embeddingFails = true;

      expect(await processAll()).toMatchObject([{ path: 'a.txt', status: 'ok' }]);

      expect(recordOf('契約')).toMatchObject({ status: 'ok', notes: { embedding: 'missing' } });
      expect(textIndex.has(sha256('契約'))).toBe(true);
      expect(vectorIndex.has(sha256('契約'))).toBe(false);
      expect(catalog.pendingCount()).toBe(0);
    });

    it('F-002/AC-37 成功なら notes.embedding は done、チャンクが 0 件なら none', async () => {
      put('a.txt', '契約');
      put('b.png', 'blank image');
      respond = (name, content) => (name === 'b.png' ? { status: 'unreadable', segments: [], usedOcr: true, durationMs: 5 } : readLines(content));
      await processAll();

      expect(recordOf('契約').notes['embedding']).toBe('done');
      expect(recordOf('blank image')).toMatchObject({ status: 'unreadable', notes: { embedding: 'none' } });
    });
  });

  describe('[6] 索引へ入れる前に落ちたとき', () => {
    it('F-002/AC-45 例外を投げずに internal の報告を返し、列に残り、もう一度の processNext で完成する', async () => {
      put('a.txt', '契約');
      await catalog.scan();
      let remaining = 1;
      const pipeline = open({ textIndex: failingIndex(() => remaining-- > 0) });

      expect(await pipeline.processNext()).toMatchObject({ contentHash: sha256('契約'), path: 'a.txt', status: 'failed', reason: 'internal' });
      expect(catalog.isPending('a.txt')).toBe(true);

      expect(await pipeline.processNext()).toMatchObject({ contentHash: sha256('契約'), path: 'a.txt', status: 'ok' });
      expect(catalog.isPending('a.txt')).toBe(false);
      expect(recordOf('契約')).toMatchObject({ status: 'ok', notes: { embedding: 'done' } });
      expect(textIndex.has(sha256('契約'))).toBe(true);
      expect(vectorIndex.has(sha256('契約'))).toBe(true);
    });

    it('F-002/AC-45 同じ内容で internal が 3 回続いたら列から外し、drain が終わる', async () => {
      put('a.txt', '契約');
      await catalog.scan();
      const pipeline = open({ textIndex: failingIndex(() => true) });

      for (const pending of [true, true, false]) {
        expect(await pipeline.processNext()).toMatchObject({ status: 'failed', reason: 'internal' });
        expect(catalog.isPending('a.txt')).toBe(pending);
      }
      expect(await pipeline.processNext()).toBeUndefined();

      put('b.txt', '別 の 契約');
      await catalog.scan();
      const reports = await drain(pipeline);
      expect(reports.map((report) => [report.path, report.reason])).toEqual(Array.from({ length: 3 }, () => ['b.txt', 'internal']));
    });

    it('F-002/AC-45 途中で成功すれば、続いた回数は数え直しになる', async () => {
      put('a.txt', '契約');
      await catalog.scan();
      const failures = [true, true, false, true, true];
      const pipeline = open({ textIndex: failingIndex(() => failures.shift() ?? false) });
      await pipeline.processNext();
      await pipeline.processNext();
      expect(await pipeline.processNext()).toMatchObject({ status: 'ok' });

      catalog.requeue(sha256('契約'));
      await pipeline.processNext();
      await pipeline.processNext();

      expect(catalog.isPending('a.txt')).toBe(true);
      expect(await pipeline.processNext()).toMatchObject({ status: 'ok' });
    });
  });

  describe('[7] 列が空になるまでの処理(drain)と停止(stop)', () => {
    it('F-002/AC-22 列の順に全部を処理し、1 件ごとに onReport を呼ぶ', async () => {
      for (const name of ['a', 'b', 'c']) put(`${name}.txt`, `content ${name}`);
      respond = (name, content) => (name === 'b.txt' ? failure('error') : readLines(content));
      await catalog.scan();
      const pendingAtReport: number[] = [];
      const reports: ProcessedReport[] = [];

      await open().drain((report: ProcessedReport) => {
        reports.push(report);
        pendingAtReport.push(catalog.pendingCount());
      });

      expect(reports.map((report) => [report.path, report.status])).toEqual([
        ['a.txt', 'ok'],
        ['b.txt', 'failed'],
        ['c.txt', 'ok'],
      ]);
      expect(pendingAtReport).toEqual([2, 1, 0]);
    });

    it('F-002/AC-22 列が空なら、onReport を呼ばずに終わる。onReport は省ける', async () => {
      expect(await drain(open())).toEqual([]);

      put('a.txt', '契約');
      await catalog.scan();
      await open().drain();
      expect(catalog.pendingCount()).toBe(0);
    });

    it('F-002/AC-22 処理の途中で stop() すると、いまの 1 件を終えて、次へ進まない', async () => {
      for (const name of ['a', 'b', 'c']) put(`${name}.txt`, `content ${name}`);
      await catalog.scan();
      const pipeline = open();
      respond = async (_name, content) => {
        pipeline.stop();
        await new Promise((resolve) => setImmediate(resolve));
        return readLines(content);
      };

      expect((await drain(pipeline)).map((report) => [report.path, report.status])).toEqual([['a.txt', 'ok']]);

      expect(extracted.map((call) => call.name)).toEqual(['a.txt']);
      expect(textIndex.has(sha256('content a'))).toBe(true);
      expect(catalog.pendingCount()).toBe(2);
    });

    it('F-002/AC-45 止めた後に開き直したパイプラインは、残りだけを処理する', async () => {
      for (const name of ['a', 'b', 'c']) put(`${name}.txt`, `content ${name}`);
      await catalog.scan();
      const stopped = open();
      await stopped.drain(() => stopped.stop());

      const restarted = open();
      expect(restarted.refresh()).toBe(0);
      expect((await drain(restarted)).map((report) => report.path)).toEqual(['b.txt', 'c.txt']);
      expect(extracted.map((call) => call.name)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    });
  });

  describe('[8] 作り直し: 版とチャンクの設定', () => {
    it('F-002/AC-45 チャンクの設定が notes.chunk に残り、同じ版・同じ設定なら列へ戻らない', async () => {
      put('a.txt', '契約');
      put('b.zip', 'archive');
      put('c.png', 'blank image');
      respond = (name, content) => {
        if (name === 'b.zip') return { status: 'unsupported' };
        return name === 'c.png' ? { status: 'unreadable', segments: [], usedOcr: true, durationMs: 5 } : readLines(content);
      };
      await processAll();

      expect(recordOf('契約').notes['chunk']).toEqual(CHUNK);
      expect(open().refresh()).toBe(0);
      expect(catalog.pendingCount()).toBe(0);
    });

    it.each<readonly [string, OpenOptions]>([
      ['抽出器の版', { extractorVersion: 'extractor 2' }],
      ['字形の版', { glyphVersion: 'glyph 2' }],
      ['分かち書きの版', { tokenizerVersion: 'spaces 2' }],
      ['チャンクの字数', { chunk: { ...CHUNK, characters: 50 } }],
      ['チャンクの重なり', { chunk: { ...CHUNK, overlap: 5 } }],
    ])('F-002/AC-45 %sが変わると列へ戻り、処理し直した後は戻らない', async (_label, changed) => {
      put('a.txt', '契約');
      put('same.txt', '契約');
      await processAll();
      put('b.txt', '別 の 契約');
      await processAll(changed);

      const pipeline = open(changed);
      // The two files with the same content are one content; b.txt is up to date already.
      expect(pipeline.refresh()).toBe(1);
      expect(catalog.isPending('a.txt')).toBe(true);
      expect(catalog.isPending('b.txt')).toBe(false);

      expect(await drain(pipeline)).toMatchObject([{ path: 'a.txt', status: 'ok' }]);
      expect(open(changed).refresh()).toBe(0);
      expect(catalog.pendingCount()).toBe(0);
    });
  });

  describe('[9] 作り直し: 時間切れと異常終了', () => {
    it.each(['timeout', 'crashed'] as const)('F-002/AC-38 %s は 1 回だけ列へ戻り、また同じ理由で失敗したら、もう戻らない', async (reason) => {
      put('a.pdf', 'heavy');
      respond = () => failure(reason);
      await processAll();
      expect(recordOf('heavy').notes['attempts']).toBe(1);

      const second = open();
      expect(second.refresh()).toBe(1);
      expect(catalog.isPending('a.pdf')).toBe(true);
      expect(await drain(second)).toMatchObject([{ status: 'failed', reason }]);
      expect(recordOf('heavy').notes['attempts']).toBe(2);

      expect(open().refresh()).toBe(0);
      expect(catalog.pendingCount()).toBe(0);
    });

    it('F-002/AC-38 やり直しで成功すれば ok になり、索引に入り、もう戻らない', async () => {
      put('a.pdf', '契約');
      respond = () => failure('timeout');
      await processAll();
      respond = (_name, content) => readLines(content);

      const second = open();
      second.refresh();
      expect(await drain(second)).toMatchObject([{ status: 'ok' }]);

      expect(recordOf('契約').status).toBe('ok');
      expect(textIndex.has(sha256('契約'))).toBe(true);
      expect(open().refresh()).toBe(0);
    });

    it.each(['error', 'empty'] as const)('F-002/AC-38 %s は列へ戻らない', async (reason) => {
      put('a.pdf', 'broken');
      respond = () => failure(reason);
      await processAll();

      expect(open().refresh()).toBe(0);
      expect(catalog.pendingCount()).toBe(0);
    });
  });

  describe('[10] 作り直し: 埋め込み', () => {
    it('F-002/AC-37 missing のものは、vectors が在る refresh だけで列へ戻り、処理すると done になる', async () => {
      put('a.txt', '契約');
      await processAll({ vectorIndex: null });

      expect(open({ vectorIndex: null }).refresh()).toBe(0);
      expect(catalog.pendingCount()).toBe(0);

      const pipeline = open();
      expect(pipeline.refresh()).toBe(1);
      await drain(pipeline);
      expect(recordOf('契約').notes['embedding']).toBe('done');
      expect(vectorIndex.has(sha256('契約'))).toBe(true);
      expect(open().refresh()).toBe(0);
    });

    it('F-002/AC-37 埋め込みの版が変わってベクトルの索引が空になったときも、列へ戻る', async () => {
      put('a.txt', '契約');
      await processAll();
      const renewed = openVectorIndex({ ledger: derived.ledger, dimensions: 2, model: 'model 2' });

      const pipeline = open({ vectorIndex: renewed });
      expect(pipeline.refresh()).toBe(1);
      await drain(pipeline);

      expect(renewed.has(sha256('契約'))).toBe(true);
      expect(open({ vectorIndex: renewed }).refresh()).toBe(0);
    });
  });

  describe('[11] 作り直し: どのファイルも持たない内容', () => {
    it('F-002/AC-45 派生物が残っていても、列へ戻さず、数えない', async () => {
      put('kept.txt', '契約 残る');
      put('gone.txt', '契約 消える');
      await processAll();
      remove('gone.txt');
      await catalog.scan();
      expect(derived.has(sha256('契約 消える'))).toBe(true);

      expect(open({ extractorVersion: 'extractor 2' }).refresh()).toBe(1);

      expect(catalog.pendingCount()).toBe(1);
      expect(catalog.next()?.contentHash).toBe(sha256('契約 残る'));
    });
  });

  describe('処理と検索のつながり', () => {
    it('F-002/AC-23・AC-24・AC-27・AC-17 処理が進むと、未処理の件数が減り、付記の付いた候補が増える', async () => {
      put('a.txt', '契約 本文');
      put('b.png', `契約 ${TSUCHI_YOSHI}`);
      respond = (name, content) => readLines(content, name === 'b.png' ? 'unreadable' : 'ok');
      await catalog.scan();
      const pipeline = open();
      const documents = openDocumentSearch({ catalog, derived, search: openHybridSearch({ text: textIndex, weights: { text: 3, vector: 7 } }) });

      expect(await documents.search('契約')).toEqual({ pending: 2, hits: [] });
      await pipeline.processNext();
      expect(await documents.search('契約')).toMatchObject({ pending: 1, hits: [{ paths: ['a.txt'], notes: [] }] });
      await pipeline.processNext();
      const { pending, hits } = await documents.search(TSUCHI_YOSHI);
      expect(pending).toBe(0);
      expect(hits).toMatchObject([{ paths: ['b.png'], notes: ['unreadable', 'glyph-remaining'] }]);
    });
  });
});
