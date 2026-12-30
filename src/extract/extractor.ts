/**
 * 文書からの抽出(F-002 基準7・8・25・26・38・39)。
 * 抽出は子プロセスで行う。落ちる・止まる文書が在っても、その 1 件の失敗として返し、子プロセスを起こし直して続ける。
 */
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Segment } from '../derived/index.js';
import { packageVersion } from '../support/package-version.js';
import { readImage } from './image-reading.js';
import type { ExtractRequest, ExtractResponse, ImageReading, RawDocument } from './protocol.js';
import { toSegments } from './segments.js';
import type { PositionSource } from './segments.js';

export type ExtractionResult =
  | { readonly status: 'ok' | 'unreadable'; readonly segments: readonly Segment[]; readonly usedOcr: boolean; readonly durationMs: number }
  | { readonly status: 'unsupported' }
  | { readonly status: 'failed'; readonly reason: 'timeout' | 'crashed' | 'error' | 'empty'; readonly message: string; readonly durationMs: number };

export interface Extractor {
  /** 例外を投げず、結果で返す。name は形式の判定(拡張子)だけに使う。content は原本から読んだ内容 */
  extract(input: { readonly name: string; readonly content: Uint8Array }): Promise<ExtractionResult>;
  /** 抽出に使った道具の版 */
  readonly versions: Readonly<Record<string, string>>;
  /** 子プロセスを止める。close の後の extract は status 'failed'・reason 'error' */
  close(): Promise<void>;
}

export interface ExtractorOptions {
  /** 子プロセスの数 */
  readonly concurrency: number;
  /** 1 件の上限の時間 */
  readonly timeoutMs: number;
  /** 子プロセスを起こすたびに呼ばれる */
  readonly onWorkerStart?: (pid: number) => void;
  /** 位置の表現の定義のファイル。既定は同梱の config/positions.json */
  readonly positionsPath?: string;
  /** OCR のモデルの置き場。省くと、Hugging Face の既定の置き場 */
  readonly ocrModelPath?: string;
}

const POSITIONS = fileURLToPath(new URL('../../config/positions.json', import.meta.url));

/** 対応する形式と、位置の取り方 */
const SOURCES: Readonly<Record<string, PositionSource>> = {
  '.pdf': 'page',
  '.pptx': 'slide',
  '.xlsx': 'sheet',
  '.xls': 'sheet',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.docx': 'order',
  '.doc': 'order',
  '.md': 'order',
  '.txt': 'order',
  '.csv': 'order',
};
/** 文字の少なさを「読み取れなかった」とみなす形式(短いメモを失敗と扱わない) */
const READABILITY_CHECKED: ReadonlySet<PositionSource> = new Set(['page', 'image']);
const MINIMUM_CHARACTERS = 100;
/** setTimeout が受け付ける最大の値。超えると、すぐに発火してしまう */
const MAXIMUM_TIMER_MS = 2 ** 31 - 1;
/** 位置の求め方の版。求め方を変えたら上げる(前の版で作った派生物が、処理待ちへ戻る) */
const POSITIONS_VERSION = '4';

type Outcome = { readonly ok: true; readonly document: RawDocument } | { readonly ok: false; readonly reason: 'timeout' | 'crashed' | 'error'; readonly message: string };

interface Job {
  readonly request: ExtractRequest;
  readonly resolve: (outcome: Outcome) => void;
}

interface Worker {
  readonly child: ChildProcess;
  readonly exited: Promise<void>;
  job: Job | undefined;
  timer: NodeJS.Timeout | undefined;
}

/** ビルドした JS が在ればそれを、無ければ(ソースのまま動かすとき)TypeScript を起こす */
function workerPath(): string {
  const built = fileURLToPath(new URL('./worker.js', import.meta.url));
  return fs.existsSync(built) ? built : fileURLToPath(new URL('./worker.ts', import.meta.url));
}

function kindsOf(file: string): Readonly<Record<string, string>> {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  for (const extension of Object.keys(SOURCES)) {
    const kind = parsed[extension];
    if (typeof kind !== 'string' || kind === '') throw new Error(`位置の表現の定義 ${file} に、${extension} の表現がありません`);
  }
  return parsed as Record<string, string>;
}

export function openExtractor(options: ExtractorOptions): Extractor {
  const kinds = kindsOf(options.positionsPath ?? POSITIONS);
  const workers = new Set<Worker>();
  const queue: Job[] = [];
  let nextId = 1;
  let closed = false;

  const finish = (worker: Worker, outcome: Outcome): void => {
    clearTimeout(worker.timer);
    const { job } = worker;
    worker.job = undefined;
    job?.resolve(outcome);
  };

  const startWorker = (): Worker => {
    const child = fork(workerPath(), [], {
      serialization: 'advanced',
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: options.ocrModelPath === undefined ? process.env : { ...process.env, XBERG_OCR_MODEL_CACHE_DIR: options.ocrModelPath },
    });
    let settle: () => void = () => undefined;
    const worker: Worker = { child, exited: new Promise((resolve) => (settle = resolve)), job: undefined, timer: undefined };
    workers.add(worker);
    if (child.pid !== undefined) options.onWorkerStart?.(child.pid);
    let gone = false;
    const onGone = (message: string): void => {
      if (gone) return;
      gone = true;
      workers.delete(worker);
      finish(worker, { ok: false, reason: 'crashed', message });
      settle();
      pump();
    };
    child.on('message', (response: ExtractResponse) => {
      if (worker.job?.request.id !== response.id) return;
      finish(worker, response.ok ? { ok: true, document: response.document } : { ok: false, reason: 'error', message: response.message });
      pump();
    });
    child.once('exit', (code, signal) => onGone(`抽出のプロセスが終了しました(${signal ?? `終了コード ${code}`})`));
    child.once('error', (error) => onGone(`抽出のプロセスを使えません: ${error.message}`));
    return worker;
  };

  const assign = (worker: Worker, job: Job): void => {
    worker.job = job;
    worker.timer = setTimeout(() => {
      finish(worker, { ok: false, reason: 'timeout', message: `抽出が上限の時間(${options.timeoutMs} ミリ秒)を超えました` });
      // 止まった処理は取り消せないので、プロセスごと終わらせる。次の 1 件は新しいプロセスで行う
      workers.delete(worker);
      worker.child.kill('SIGKILL');
      pump();
    }, Math.min(options.timeoutMs, MAXIMUM_TIMER_MS));
    worker.child.send(job.request, (error) => {
      if (error !== null && worker.job === job) finish(worker, { ok: false, reason: 'crashed', message: `抽出のプロセスへ渡せません: ${error.message}` });
    });
  };

  function pump(): void {
    while (!closed && queue.length > 0) {
      const idle = [...workers].find((worker) => worker.job === undefined && worker.child.connected);
      if (idle === undefined && workers.size >= options.concurrency) return;
      const job = queue.shift();
      if (job === undefined) return;
      assign(idle ?? startWorker(), job);
    }
  }

  return Object.freeze({
    versions: Object.freeze({ extractor: `xberg ${packageVersion('@xberg-io/xberg')}`, spreadsheet: `sheetjs ${packageVersion('xlsx')}`, positions: POSITIONS_VERSION }),
    async extract(input: { readonly name: string; readonly content: Uint8Array }): Promise<ExtractionResult> {
      const extension = path.extname(input.name).toLowerCase();
      const source = SOURCES[extension];
      const kind = kinds[extension];
      if (source === undefined || kind === undefined) return { status: 'unsupported' };
      const startedAt = performance.now();
      const elapsed = (): number => Math.round(performance.now() - startedAt);
      if (closed) return { status: 'failed', reason: 'error', message: '抽出器は閉じられています', durationMs: elapsed() };
      if (input.content.byteLength === 0) return { status: 'failed', reason: 'empty', message: 'ファイルが空です', durationMs: elapsed() };

      const read = (reading: ImageReading): Promise<Outcome> =>
        new Promise((resolve) => {
          // 拡張子の大文字・小文字で判定が変わらないよう、名前は拡張子だけを渡す
          queue.push({ request: { id: nextId++, name: `document${extension}`, content: input.content, reading }, resolve });
          pump();
        });
      const outcome = await (source === 'image' ? readImage(read) : read('auto'));
      if (!outcome.ok) return { status: 'failed', reason: outcome.reason, message: outcome.message, durationMs: elapsed() };

      const segments = toSegments(outcome.document, source, kind);
      const { usedOcr } = outcome.document;
      if (READABILITY_CHECKED.has(source)) {
        const characters = segments.reduce((sum, segment) => sum + [...segment.text].length, 0);
        return { status: characters < MINIMUM_CHARACTERS ? 'unreadable' : 'ok', segments, usedOcr, durationMs: elapsed() };
      }
      if (segments.length === 0) return { status: 'failed', reason: 'empty', message: '文字がありません', durationMs: elapsed() };
      return { status: 'ok', segments, usedOcr, durationMs: elapsed() };
    },
    async close(): Promise<void> {
      closed = true;
      for (const job of queue.splice(0)) job.resolve({ ok: false, reason: 'error', message: '抽出器は閉じられています' });
      await Promise.all(
        [...workers].map((worker) => {
          worker.child.kill('SIGKILL');
          return worker.exited;
        }),
      );
    },
  });
}
