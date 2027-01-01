/**
 * 取り込みの全体(F-002)。モデルの準備、走査、バージョンの保管、抽出と索引、後始末を裏で進める。
 * 準備を待たずに返るので、サーバーは先に待ち受けを始められる。準備の間も、前の起動で処理した文書は全文検索で見つかる。
 */
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDerivedStore } from '../derived/index.js';
import type { DerivedRecord } from '../derived/index.js';
import { ensureModelFiles, loadModelManifest, openEmbedder } from '../embed/index.js';
import type { Embedder } from '../embed/index.js';
import { openExtractor } from '../extract/index.js';
import type { Extractor, ExtractorOptions } from '../extract/index.js';
import type { FileKeys } from '../files/index.js';
import { openConfusableDetector, openGlyphNormalizer } from '../glyph/index.js';
import { openHybridSearch, openTextIndex, openTokenizer, openVectorIndex } from '../index/index.js';
import type { SharedVectorIndex } from '../index/index.js';
import type { SourceRoot } from '../storage/index.js';
import type { TrashedContents } from '../trash/index.js';
import type { VersionStore } from '../version/index.js';
import { openCatalog } from './catalog.js';
import type { Catalog, CatalogFile, ScanReport } from './catalog.js';
import { openCleaner } from './cleaner.js';
import type { Cleaner } from './cleaner.js';
import { openDocumentSearch } from './document-search.js';
import type { DocumentSearch } from './document-search.js';
import { openLease } from './lease.js';
import { startPeriodicScan } from './periodic-scan.js';
import { openPipeline } from './pipeline.js';
import type { Pipeline, ProcessedReport } from './pipeline.js';
import { openVersionKeeper } from './version-keeper.js';

/** leader が取り込む。同じ派生物の置き場を使うプロセスのうち 1 つだけ */
export type IngestionRole = 'leader' | 'follower';

export interface IngestionStatus {
  readonly phase: 'preparing' | 'running' | 'stopped';
  readonly pending: number;
  /** 埋め込みを使えるか */
  readonly embedding: 'preparing' | 'ready' | 'unavailable';
}

/** 検索の候補に入っていないファイル */
export interface UnprocessedFile {
  readonly path: string;
  /** 'pending' は処理待ち。ほかは失敗の種別 */
  readonly reason: string;
}

/** 検索できるか。pending は、処理待ちか、まだ走査していない */
export type Readiness = { readonly state: 'ready' | 'pending' } | { readonly state: 'failed'; readonly reason: string };

export interface Ingestion {
  readonly search: DocumentSearch;
  status(): IngestionStatus;
  role(): IngestionRole;
  /** 起動してから最初の走査を終えていないか。true の間は、在る文書が候補にも未処理にも出ないことが在る */
  preparing(): boolean;
  /** 未処理のファイルと、抽出に失敗したファイル(path の昇順)。対象外の形式は入れない */
  unprocessed(): readonly UnprocessedFile[];
  /** それぞれのパスのファイルを検索できるか */
  readiness(paths: readonly string[]): readonly Readiness[];
  /** 一覧に在るファイルと、その処理の結果(処理待ちなら無い)。一覧に無ければ undefined */
  document(path: string): { readonly file: CatalogFile; readonly record?: DerivedRecord } | undefined;
  /** 一覧の出し入れ(Filetto の中での操作を反映するため)。止めた後は undefined */
  entries(): Pick<Catalog, 'find' | 'take' | 'takeUnder' | 'put'> | undefined;
  /** 準備と、最初の走査の分の処理が終わるまで待つ */
  settled(): Promise<void>;
  /** 派生物の後始末を 1 回行う。消した数 */
  clean(): Promise<number>;
  /** 処理中の 1 件を待たずに止める(結果は記録しない。次の起動でやり直す) */
  stop(): Promise<void>;
}

/** 試験での差し替え。省いたものは本物 */
export interface IngestionParts {
  readonly openExtractor?: (options: ExtractorOptions) => Extractor;
  readonly ensureModelFiles?: typeof ensureModelFiles;
  readonly openEmbedder?: typeof openEmbedder;
  readonly openTokenizer?: typeof openTokenizer;
}

export interface IngestionOptions {
  readonly source: SourceRoot;
  readonly derivedPath: string;
  readonly modelPath: string;
  readonly extract: { readonly concurrency: number; readonly timeoutMs: number };
  readonly chunk: { readonly characters: number; readonly overlap: number };
  readonly weights: { readonly text: number; readonly vector: number };
  readonly scanIntervalMs: number;
  /** 台帳・バージョンの保管を開けなかったときは渡さない */
  readonly fileKeys?: FileKeys;
  readonly versions?: VersionStore;
  readonly trashed?: TrashedContents;
  /** 1 行(改行なし)。本文の文字は出さない */
  readonly log: (line: string) => void;
  readonly clock?: () => Date;
  /** 取り込みの印の期限と、更新の間隔(ミリ秒)。省略は 30 秒と 5 秒 */
  readonly leaseMs?: number;
  readonly leaseIntervalMs?: number;
  readonly timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void };
  readonly parts?: IngestionParts;
}

/** OCR のモデルを取得させるために、起動のときに 1 回読ませる画像 */
const WARMUP_IMAGE = fileURLToPath(new URL('../../config/ocr-warmup.png', import.meta.url));

/** 止めるときに、進行中の処理が終わるのを待つ時間。終わらない処理は待たない(結果は記録されない) */
const STOP_GRACE_MS = 1000;
/** 派生物の大きさの、原本に対する割合の目安。超えたら記録する */
const MAXIMUM_DERIVED_RATIO = 0.5;

/** 大きさを、読みやすい単位で書く */
function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} バイト`;
  const step = Math.min(3, Math.floor(Math.log2(bytes) / 10));
  return `${(bytes / 1024 ** step).toFixed(1)} ${['', 'KB', 'MB', 'GB'][step]}`;
}

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_LEASE_INTERVAL_MS = 5_000;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s*\n\s*/g, ' ');

export async function startIngestion(options: IngestionOptions): Promise<Ingestion> {
  const { source, parts = {} } = options;
  const clock = options.clock === undefined ? {} : { clock: options.clock };
  const derived = openDerivedStore({ derivedPath: options.derivedPath, ...clock });

  const lease = openLease({ ledger: derived.ledger, leaseMs: options.leaseMs ?? DEFAULT_LEASE_MS });
  /** 取り込むのは leader だけ。follower は、leader の保存したものを検索する */
  let role: IngestionRole = lease.renew() ? 'leader' : 'follower';
  let phase: IngestionStatus['phase'] = 'preparing';
  /** 最初の走査を終えたか。ほかのプロセスが取り込んでいるときは、索引を使えるようになったら true にする(その走査が済んだかは分からない) */
  let scanned = false;
  let embedding: IngestionStatus['embedding'] = 'preparing';
  let embedder: Embedder | undefined;
  let vectorIndex: SharedVectorIndex | undefined;
  let extractor: Extractor | undefined;
  let pipeline: Pipeline | undefined;
  let cleaner: Cleaner | undefined;
  let scanner: { stop(): Promise<void> } | undefined;
  const isStopped = (): boolean => phase === 'stopped';
  const stopping = new AbortController();
  const log = (line: string): void => {
    if (!isStopped()) options.log(line);
  };

  const tokenizer = await (parts.openTokenizer ?? openTokenizer)();
  const catalog = openCatalog({ source, ledger: derived.ledger, ...(options.fileKeys === undefined ? {} : { fileKeys: options.fileKeys }), ...clock });
  const textIndex = openTextIndex({ ledger: derived.ledger, tokenizer });
  const keeper =
    options.versions === undefined || options.fileKeys === undefined
      ? undefined
      : openVersionKeeper({ catalog, source, fileKeys: options.fileKeys, versions: options.versions });

  // 準備が済むまでは全文検索だけで返し、モデルが使えるようになったら統合した検索に替える
  let hybrid = openHybridSearch({ text: textIndex, weights: options.weights });
  const search = openDocumentSearch({
    catalog,
    derived,
    search: {
      search: (query, searchOptions) => {
        // ほかのプロセスが取り込んだ分を、索引へ入れてから探す
        textIndex.sync();
        vectorIndex?.sync();
        return hybrid.search(query, searchOptions);
      },
    },
  });

  const clean = async (): Promise<number> => {
    if (cleaner === undefined || isStopped() || role !== 'leader') return 0;
    const removed = await cleaner.run();
    if (removed.length > 0) log(`指すファイルの無くなった派生物を消しました: ${removed.length} 件`);
    return removed.length;
  };

  /** 埋め込みのモデルをそろえる。失敗しても、全文検索だけで続ける */
  const prepareEmbedding = async (): Promise<void> => {
    const manifest = loadModelManifest();
    const files = await (parts.ensureModelFiles ?? ensureModelFiles)({ modelPath: options.modelPath, manifest, fetch: (url) => fetch(url, { signal: stopping.signal }) });
    if (isStopped()) return;
    if (files.status === 'unavailable') {
      embedding = 'unavailable';
      log(`${messageOf(files.message)}。全文検索だけで続けます`);
      return;
    }
    embedder = (parts.openEmbedder ?? openEmbedder)({ directory: files.directory, manifest });
    vectorIndex = openVectorIndex({ ledger: derived.ledger, dimensions: embedder.dimensions, model: Object.values(embedder.versions).join(' ') });
    hybrid = openHybridSearch({
      text: textIndex,
      vectors: { index: vectorIndex, embedder },
      weights: options.weights,
      onVectorError: (error) => log(`検索語の埋め込みに失敗したため、全文検索だけで返しました: ${messageOf(error)}`),
    });
    embedding = 'ready';
  };

  /** 抽出器を開き、OCR のモデルをそろえる。そろわなくても取り込みは進める */
  const prepareExtractor = async (): Promise<{ extractor: Extractor; ocrReady: boolean }> => {
    const opened = (parts.openExtractor ?? openExtractor)({ ...options.extract, ocrModelPath: path.join(options.modelPath, 'ocr') });
    extractor = opened;
    const warmup = await opened.extract({ name: path.basename(WARMUP_IMAGE), content: fs.readFileSync(WARMUP_IMAGE) });
    if (warmup.status === 'failed') log(`OCR の準備に失敗しました。画像と、文字の層の無い PDF は読めません(次の起動でモデルがそろえば、やり直します): ${messageOf(warmup.message)}`);
    return { extractor: opened, ocrReady: warmup.status !== 'failed' };
  };

  /** 一時的に読めなかった内容。次の走査の後に、列へ戻す */
  const unread = new Set<string>();
  const onProcessed = (report: ProcessedReport): void => {
    if (report.reason === 'unreadable-source') unread.add(report.contentHash);
    const reason = report.reason === undefined ? '' : ` 原因 ${report.reason}`;
    const ocr = report.usedOcr === undefined ? '' : ` OCR ${report.usedOcr ? 'あり' : 'なし'}`;
    log(`取り込み: ${report.path} 状態 ${report.status}${reason} 所要 ${report.durationMs} ミリ秒${ocr}`);
    if (report.embeddingError !== undefined) log(`埋め込みに失敗したため、全文検索だけで見つかります(次の起動でやり直します): ${report.path} ${messageOf(report.embeddingError)}`);
  };

  const scan = async (): Promise<ScanReport> => {
    const report = await catalog.scan();
    scanned = true;
    for (const { path: target, message } of report.failed) log(`原本を読めません(次の走査でやり直します): ${target} ${messageOf(message)}`);
    for (const { path: target, message } of (await keeper?.run())?.failed ?? []) log(`バージョンを保管できません(次の走査でやり直します): ${target} ${messageOf(message)}`);
    for (const contentHash of unread) catalog.requeue(contentHash);
    unread.clear();
    return report;
  };

  /** 派生物が原本に比べて大きくなりすぎていないかを見る(非機能の要求)。起動ごとに 1 回だけ記録する */
  let sizeReported = false;
  const checkSize = (): void => {
    const originals = catalog.files().reduce((sum, file) => sum + file.size, 0);
    if (sizeReported || originals === 0) return;
    const row = derived.ledger.get<{ bytes: number }>('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()');
    const bytes = Number(row?.bytes ?? 0);
    if (bytes / originals <= MAXIMUM_DERIVED_RATIO) return;
    sizeReported = true;
    log(`派生物の大きさが、原本の 50% を超えました: 派生物 ${sizeText(bytes)}、原本 ${sizeText(originals)}`);
  };

  /** 走査のたびに、列が空になるまで処理してから後始末をする。処理の途中の走査で増えた分は、同じ流れが拾う */
  let working: Promise<void> | undefined;
  const work = (): Promise<void> => {
    working ??= (async () => {
      do {
        await pipeline?.drain(onProcessed);
        await clean();
        // 後始末の間に置かれた分も、次の走査を待たせない
      } while (pipeline !== undefined && !isStopped() && catalog.pendingCount() > 0);
      if (!isStopped() && role === 'leader') checkSize();
    })()
      .catch((error: unknown) => log(`取り込みの処理に失敗しました: ${messageOf(error)}`))
      .finally(() => {
        working = undefined;
      });
    return working;
  };

  /** 処理待ちが在れば、次の走査を待たずに始める。最初の走査が済むまでは、走査の後の処理に任せる */
  const wake = (): void => {
    if (role === 'leader' && pipeline !== undefined && scanned && !isStopped() && catalog.pendingCount() > 0) void work();
  };

  let settle: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => (settle = resolve));

  /** 取り込みを始める。leader でなくなっていたら何もしない */
  const lead = ({ extractor: opened, ocrReady }: { extractor: Extractor; ocrReady: boolean }): void => {
    if (isStopped() || role !== 'leader') return;
    // 前の leader が保存した分を入れてから、作り直すものを決める
    textIndex.sync();
    vectorIndex?.sync();
    pipeline = openPipeline({
      catalog,
      source,
      derived,
      extractor: opened,
      glyphs: openGlyphNormalizer(),
      confusables: openConfusableDetector(),
      tokenizer,
      textIndex,
      ...(embedder === undefined || vectorIndex === undefined ? {} : { vectors: { index: vectorIndex, embedder } }),
      chunk: options.chunk,
      ocrReady,
    });
    if (options.trashed !== undefined) {
      cleaner = openCleaner({ catalog, derived, textIndex, ...(vectorIndex === undefined ? {} : { vectorIndex }), trashed: options.trashed });
    }
    const outdated = pipeline.refresh();
    if (outdated > 0) log(`作り直す文書を処理待ちへ戻しました: ${outdated} 件`);
    phase = 'running';
    scanner = startPeriodicScan({
      catalog: { scan },
      intervalMs: options.scanIntervalMs,
      ...(options.timers === undefined ? {} : { timers: options.timers }),
      onReport: () => void work().then(settle),
      onError: (error) => {
        log(`原本を走査できません(次の走査でやり直します): ${messageOf(error)}`);
        settle();
      },
    });
  };

  /** 取り込みをやめる。処理中の 1 件は、抽出器を閉じると失敗として返ってくるので、それを記録しないように先に打ち切る */
  const yieldLead = async (): Promise<void> => {
    pipeline?.abort();
    const ending = [extractor?.close(), scanner?.stop(), working];
    pipeline = undefined;
    cleaner = undefined;
    extractor = undefined;
    scanner = undefined;
    await Promise.allSettled(ending);
  };

  const reportFailure = (error: unknown): void => {
    log(`取り込みを始められません: ${messageOf(error)}`);
    settle();
  };

  /** 準備と、役割の切り替え。1 つずつ順に行う */
  let changing: Promise<void> = (async () => {
    const [opened] = await Promise.all([role === 'leader' ? prepareExtractor() : undefined, prepareEmbedding()]);
    if (isStopped()) return;
    if (opened !== undefined) lead(opened);
    if (role === 'leader') return;
    phase = 'running';
    scanned = true;
    settle();
  })().catch(reportFailure);

  const changeRole = async (): Promise<void> => {
    // 待っている間に、役割が戻っていることが在る
    if (isStopped() || (role === 'leader') === (pipeline !== undefined)) return;
    await yieldLead();
    if (role === 'leader' && !isStopped()) lead(await prepareExtractor());
  };

  const renewal = setInterval(() => {
    let held: boolean;
    try {
      held = lease.renew();
    } catch (error) {
      log(`取り込みの印を更新できません(次の回でやり直します): ${messageOf(error)}`);
      return;
    }
    // ほかのプロセスが一覧へ入れた分も、走査を待たずに拾う
    if (held === (role === 'leader')) return wake();
    role = held ? 'leader' : 'follower';
    log(held ? '文書の取り込みを引き継ぎました' : '文書の取り込みを、ほかのプロセスへ譲りました');
    changing = changing.then(changeRole).catch(reportFailure);
  }, options.leaseIntervalMs ?? DEFAULT_LEASE_INTERVAL_MS);
  renewal.unref();

  return Object.freeze({
    search,
    role: () => role,
    preparing: () => !scanned,
    status: () => ({ phase, pending: isStopped() ? 0 : catalog.pendingCount(), embedding }),
    unprocessed(): readonly UnprocessedFile[] {
      const pending = new Set(catalog.pendingPaths());
      const outcomes = derived.outcomes();
      return catalog.files().flatMap(({ path: target, contentHash }): UnprocessedFile[] => {
        if (pending.has(target)) return [{ path: target, reason: 'pending' }];
        const outcome = outcomes.get(contentHash);
        // 処理の途中で諦めて、結果を残せなかったもの
        if (outcome === undefined) return [{ path: target, reason: 'internal' }];
        return outcome.status === 'failed' ? [{ path: target, reason: outcome.reason ?? 'internal' }] : [];
      });
    },
    readiness(paths: readonly string[]): readonly Readiness[] {
      const pending = new Set(catalog.pendingPaths());
      const outcomes = derived.outcomes();
      return paths.map((target): Readiness => {
        const file = catalog.find(target);
        if (file === undefined || pending.has(target)) return { state: 'pending' };
        const outcome = outcomes.get(file.contentHash);
        if (outcome?.status === 'ok' || outcome?.status === 'unreadable') return { state: 'ready' };
        return { state: 'failed', reason: outcome?.status === 'unsupported' ? 'unsupported' : (outcome?.reason ?? 'internal') };
      });
    },
    document(target: string): { readonly file: CatalogFile; readonly record?: DerivedRecord } | undefined {
      const file = catalog.find(target);
      if (file === undefined) return undefined;
      const record = catalog.isPending(target) ? undefined : derived.get(file.contentHash);
      return record === undefined ? { file } : { file, record };
    },
    entries: () =>
      isStopped()
        ? undefined
        : {
            find: (target: string) => catalog.find(target),
            take: (target: string) => catalog.take(target),
            takeUnder: (folder: string) => catalog.takeUnder(folder),
            put(file: CatalogFile): void {
              try {
                catalog.put(file);
                // 外していた間に後始末が走ると、派生物が消えている
                if (!derived.has(file.contentHash)) catalog.requeue(file.contentHash);
              } catch (error) {
                // ファイルの操作は済んでいるので、失敗にしない
                log(`一覧へ入れられません(次の走査が拾います): ${file.path} ${messageOf(error)}`);
              }
              wake();
            },
          },
    settled: () => settled,
    clean,
    async stop(): Promise<void> {
      if (isStopped()) return;
      phase = 'stopped';
      clearInterval(renewal);
      stopping.abort();
      settle();
      // 処理中の 1 件は、抽出器を閉じると失敗として返ってくる。それを記録しないように、先に打ち切る
      pipeline?.abort();
      await Promise.all([extractor?.close(), embedder?.close()]);
      let timer: NodeJS.Timeout | undefined;
      const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_GRACE_MS)));
      await Promise.race([Promise.allSettled([changing, scanner?.stop(), working]), grace]);
      clearTimeout(timer);
      try {
        lease.release();
      } finally {
        derived.close();
      }
    },
  });
}
