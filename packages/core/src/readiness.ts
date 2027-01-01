import { ERROR_INVALID_RESPONSE } from './client.js';
import type { ApiCall, FilettoError } from './client.js';
import { createStore } from './store.js';

/**
 * 検索の準備の状態(F-007 基準 5・6)。描画はしない。
 * 準備中のファイルが在る間だけ取り直し、無ければ次の refresh() まで何も送らない。
 */

export interface ReadinessState {
  /** サーバーが起動の直後で、文書を読み終えていない */
  readonly preparing: boolean;
  /** 準備中のファイルの数 */
  readonly pending: number;
  /** 読み取りに失敗したファイルの数 */
  readonly failed: number;
  /** 取得の誤り。その間も、ほかの値は直前のまま */
  readonly error: FilettoError | null;
}

export interface Readiness {
  /** いまの状態。状態が変わらない間は、同じ参照を返す */
  getState(): ReadinessState;
  /** 状態が変わるたびに呼ばれる。戻り値は購読の解除 */
  subscribe(listener: (state: ReadinessState) => void): () => void;
  /** すぐに取り直す。ファイルを置いた後に呼ぶ。準備中のファイルが在れば、無くなるまで自分で取り直し続ける */
  refresh(): Promise<void>;
  /** 自分での取り直しをやめる。refresh() でまた始まる */
  stop(): void;
}

export interface ReadinessOptions {
  /** 取り直しの間隔(ミリ秒)。省略は 3000、上限は 5000 */
  readonly intervalMs?: number;
}

const DEFAULT_INTERVAL_MS = 3000;
const MAXIMUM_INTERVAL_MS = 5000;

function countsOf(body: unknown): Omit<ReadinessState, 'error'> | null {
  const { preparing, pending, failed } = (body ?? {}) as Partial<ReadinessState>;
  return typeof preparing === 'boolean' && typeof pending === 'number' && typeof failed === 'number' ? { preparing, pending, failed } : null;
}

export function createReadiness(call: ApiCall, options: ReadinessOptions = {}): Readiness {
  const intervalMs = Math.min(options.intervalMs ?? DEFAULT_INTERVAL_MS, MAXIMUM_INTERVAL_MS);
  const store = createStore<ReadinessState>({ preparing: false, pending: 0, failed: 0, error: null });
  /** 最後に始めた取得の番号。遅れて届いた古い応答を捨てる */
  let latest = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = (): void => {
    latest += 1;
    clearTimeout(timer);
  };
  const refresh = async (): Promise<void> => {
    stop();
    const ticket = latest;
    const result = await call('GET', '/api/readiness');
    if (ticket !== latest) return;
    const before = store.getState();
    const counts = result.ok ? countsOf(result.body) : null;
    const code = result.ok ? ERROR_INVALID_RESPONSE : result.code;
    const next: ReadinessState = counts === null ? { ...before, error: before.error?.code === code ? before.error : { code } } : { ...counts, error: null };
    if ((Object.keys(next) as (keyof ReadinessState)[]).some((key) => next[key] !== before[key])) store.update(next);
    // 購読者が refresh() か stop() を呼んでいれば、そちらに任せる
    if (ticket === latest && (next.preparing || next.pending > 0)) timer = setTimeout(() => void refresh(), intervalMs);
  };

  return { getState: store.getState, subscribe: store.subscribe, refresh, stop };
}
