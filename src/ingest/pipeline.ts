/**
 * 処理待ちの列から 1 件ずつ、抽出・字形・チャンク・索引・埋め込みを通す(F-002 基準22・25・37・38・45)。
 * 派生物と索引の全部を書き終えてから列を外すので、途中で止まっても、次に同じ 1 件からやり直せる。
 */
import type { DerivedRecord, DerivedStore, Segment } from '../derived/index.js';
import type { Embedder } from '../embed/index.js';
import type { ExtractionResult, Extractor } from '../extract/index.js';
import type { CharCount, ConfusableDetector, GlyphNormalizer } from '../glyph/index.js';
import { toChunks } from '../index/index.js';
import type { Chunk, TextIndex, Tokenizer, VectorIndex } from '../index/index.js';
import type { SourceRoot } from '../storage/index.js';
import type { Catalog } from './catalog.js';
import { readSource } from './read-source.js';

export type ProcessedStatus = 'ok' | 'unreadable' | 'failed' | 'unsupported';

export interface ProcessedReport {
  readonly contentHash: string;
  readonly path: string;
  readonly status: ProcessedStatus;
  /** failed のときの原因の種別 */
  readonly reason?: string;
  readonly usedOcr?: boolean;
  readonly durationMs: number;
  /** 埋め込みの計算に失敗した理由(全文検索の候補には入る) */
  readonly embeddingError?: string;
}

export interface Pipeline {
  /** 列の先頭の 1 件を処理する。列が空なら undefined。例外を投げない */
  processNext(): Promise<ProcessedReport | undefined>;
  /** 列が空になるまで処理する。途中の stop() で、次の 1 件へ進まずに終わる */
  drain(onReport?: (report: ProcessedReport) => void): Promise<void>;
  stop(): void;
  /** 処理中の 1 件の結果を記録せずに終わる(列に残し、次の起動でやり直す) */
  abort(): void;
  /** 起動のときに 1 回呼ぶ。作り直すべきものを列へ戻す。戻した内容の数を返す */
  refresh(): number;
}

export interface PipelineOptions {
  readonly catalog: Catalog;
  readonly source: SourceRoot;
  readonly derived: DerivedStore;
  readonly extractor: Pick<Extractor, 'extract' | 'versions'>;
  readonly glyphs: GlyphNormalizer;
  readonly confusables: ConfusableDetector;
  readonly tokenizer: Pick<Tokenizer, 'versions'>;
  readonly textIndex: TextIndex;
  /** モデルを使えないときは渡さない */
  readonly vectors?: { readonly index: VectorIndex; readonly embedder: Pick<Embedder, 'embedPassages' | 'versions'> };
  readonly chunk: { readonly characters: number; readonly overlap: number };
  /** OCR のモデルがそろっているか。既定は true。false の間に読めなかったものは、true で開いた refresh() が列へ戻す */
  readonly ocrReady?: boolean;
}

type Embedding = 'done' | 'missing' | 'none';

/** やり直せば成功しうる失敗。次の起動で 1 回だけやり直す */
const RETRYABLE: ReadonlySet<unknown> = new Set(['timeout', 'crashed']);
const MAXIMUM_ATTEMPTS = 2;
/** 同じ内容の処理が、索引への書き込みなどで続けて失敗したときに諦める回数 */
const MAXIMUM_INTERNAL_FAILURES = 3;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 部分ごとの数を、文字ごとに合わせる(出た順) */
function merge<T extends { readonly count: number }>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const merged = new Map<string, T>();
  for (const item of items) {
    const found = merged.get(keyOf(item));
    merged.set(keyOf(item), found === undefined ? item : { ...found, count: found.count + item.count });
  }
  return [...merged.values()];
}

export function openPipeline(options: PipelineOptions): Pipeline {
  const { catalog, source, derived, extractor, glyphs, confusables, tokenizer, textIndex, vectors, chunk, ocrReady = true } = options;
  /** 変わったら抽出と索引を作り直す版 */
  const versions = { ...extractor.versions, ...glyphs.versions, ...tokenizer.versions };
  const internalFailures = new Map<string, number>();
  let stopped = false;
  let aborted = false;
  const checkAborted = (): void => {
    if (aborted) throw new Error('打ち切られました');
  };

  /** 同じ内容のファイルの名前を順に試す(拡張子の違う写しのどれかが対応する形式なら、それで読む) */
  const extract = async (contentHash: string, content: Uint8Array): Promise<ExtractionResult> => {
    let result: ExtractionResult = { status: 'unsupported' };
    for (const file of catalog.filesOf(contentHash)) {
      result = await extractor.extract({ name: file.path.split('/').at(-1) ?? file.path, content });
      if (result.status !== 'unsupported') break;
    }
    return result;
  };

  const normalize = (segments: readonly Segment[]): { segments: Segment[]; notes: Record<string, unknown> } => {
    const results = segments.map((segment) => glyphs.normalize(segment.text));
    const normalized = segments.map((segment, index) => ({ ...segment, text: results[index]?.text ?? segment.text }));
    return {
      segments: normalized,
      notes: {
        glyph: {
          replaced: merge(
            results.flatMap((result) => result.replaced),
            (item) => item.from,
          ),
          remaining: merge(
            results.flatMap((result) => result.remaining),
            (item) => item.char,
          ),
        },
        confusables: merge<CharCount>(
          normalized.flatMap((segment) => confusables.detect(segment.text)),
          (item) => item.char,
        ),
      },
    };
  };

  const embed = async (chunks: readonly Chunk[]): Promise<{ state: Embedding; vectors: readonly Float32Array[]; message?: string }> => {
    if (chunks.length === 0) return { state: 'none', vectors: [] };
    if (vectors === undefined) return { state: 'missing', vectors: [] };
    try {
      return { state: 'done', vectors: await vectors.embedder.embedPassages(chunks.map((item) => item.text)) };
    } catch (error) {
      return { state: 'missing', vectors: [], message: messageOf(error) };
    }
  };

  /** 前にも同じ種類の失敗をしていれば、その回数に足す */
  const attemptsOf = (contentHash: string): number => {
    const before = derived.get(contentHash);
    const attempts = before?.status === 'failed' && RETRYABLE.has(before.notes['reason']) ? before.notes['attempts'] : 0;
    return (typeof attempts === 'number' ? attempts : 0) + 1;
  };

  const forget = (contentHash: string): void => {
    textIndex.remove(contentHash);
    vectors?.index.remove(contentHash);
  };

  const store = async (contentHash: string, content: Uint8Array): Promise<Omit<ProcessedReport, 'contentHash' | 'path'>> => {
    const result = await extract(contentHash, content);
    checkAborted();
    /** 読めなかった理由が、OCR のモデルが無いことかもしれないという印 */
    const withoutOcr = ocrReady ? {} : { ocrReady: false };
    if (result.status === 'unsupported' || result.status === 'failed') {
      const failure = result.status === 'failed' ? { reason: result.reason, message: result.message, attempts: attemptsOf(contentHash), durationMs: result.durationMs, ...withoutOcr } : {};
      derived.put({ contentHash, status: result.status, segments: [], versions, notes: { chunk, ...failure } });
      forget(contentHash);
      return result.status === 'failed' ? { status: 'failed', reason: result.reason, durationMs: result.durationMs } : { status: 'unsupported', durationMs: 0 };
    }

    const { segments, notes } = normalize(result.segments);
    const chunks = toChunks(segments, chunk);
    const embedding = await embed(chunks);
    checkAborted();
    const { status, usedOcr, durationMs } = result;
    derived.put({
      contentHash,
      status,
      segments,
      versions: { ...versions, ...(embedding.state === 'done' ? vectors?.embedder.versions : {}) },
      notes: { ...notes, chunk, usedOcr, durationMs, ...(status === 'unreadable' ? withoutOcr : {}), embedding: embedding.state, ...(embedding.message === undefined ? {} : { embeddingMessage: embedding.message }) },
    });
    textIndex.add(contentHash, chunks);
    if (embedding.state === 'done') vectors?.index.add(contentHash, embedding.vectors);
    else vectors?.index.remove(contentHash);
    return { status, usedOcr, durationMs, ...(embedding.message === undefined ? {} : { embeddingError: embedding.message }) };
  };

  const processNext = async (): Promise<ProcessedReport | undefined> => {
    const item = catalog.next();
    if (item === undefined) return undefined;
    const { contentHash, file } = item;
    const startedAt = performance.now();
    const failed = (reason: string): ProcessedReport => ({ contentHash, path: file.path, status: 'failed', reason, durationMs: Math.round(performance.now() - startedAt) });

    let content: Uint8Array;
    try {
      const read = await readSource(source, file.path);
      if (read.contentHash !== contentHash) throw new Error('走査の後に書き換えられました');
      content = read.content;
    } catch {
      if (aborted) return failed('aborted');
      // いまの内容は、次の走査が見つけて列へ入れる
      catalog.complete(contentHash);
      return failed('unreadable-source');
    }

    try {
      const report = await store(contentHash, content);
      catalog.complete(contentHash);
      internalFailures.delete(contentHash);
      return { contentHash, path: file.path, ...report };
    } catch {
      if (aborted) return failed('aborted');
      const count = (internalFailures.get(contentHash) ?? 0) + 1;
      internalFailures.set(contentHash, count);
      if (count >= MAXIMUM_INTERNAL_FAILURES) {
        catalog.complete(contentHash);
        internalFailures.delete(contentHash);
      }
      return failed('internal');
    }
  };

  const isStale = (record: DerivedRecord | undefined): boolean => {
    // 処理の途中で諦めたもの
    if (record === undefined) return true;
    const { notes } = record;
    const previous = notes['chunk'] as { characters?: number; overlap?: number } | undefined;
    if (previous?.characters !== chunk.characters || previous.overlap !== chunk.overlap) return true;
    if (Object.entries(versions).some(([name, version]) => record.versions[name] !== version)) return true;
    if (notes['ocrReady'] === false) return ocrReady;
    if (record.status === 'failed') return RETRYABLE.has(notes['reason']) && Number(notes['attempts']) < MAXIMUM_ATTEMPTS;
    if (record.status === 'unsupported') return false;
    if (!textIndex.has(record.contentHash)) return true;
    return vectors !== undefined && notes['embedding'] !== 'none' && !vectors.index.has(record.contentHash);
  };

  return Object.freeze({
    processNext,
    async drain(onReport?: (report: ProcessedReport) => void): Promise<void> {
      while (!stopped) {
        const report = await processNext();
        if (report === undefined) return;
        onReport?.(report);
      }
    },
    stop(): void {
      stopped = true;
    },
    abort(): void {
      stopped = true;
      aborted = true;
    },
    refresh(): number {
      const settled = new Set(catalog.files().map((file) => file.contentHash));
      let count = 0;
      for (const contentHash of settled) {
        const file = catalog.filesOf(contentHash)[0];
        if (file === undefined || catalog.isPending(file.path) || !isStale(derived.get(contentHash))) continue;
        catalog.requeue(contentHash);
        count += 1;
      }
      return count;
    },
  });
}
