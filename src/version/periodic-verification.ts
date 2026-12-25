import type { VerificationReport, VersionStore } from './version-store.js';

interface Timers {
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const systemTimers: Timers = {
  setInterval: (handler, ms) => globalThis.setInterval(handler, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>),
};

/**
 * 保管領域の定期検証を始める(F-001 基準20・24)。intervalMs ごとに store.verify() を呼び、結果を onReport へ渡す。
 * 間隔は呼ぶ側が設定から渡す(ここに値を持たない)。前の検証が終わっていない間に来た回は飛ばす
 */
export function startPeriodicVerification(
  store: VersionStore,
  options: { intervalMs: number; onReport?: (report: VerificationReport) => void; timers?: Timers },
): { stop(): void } {
  const timers = options.timers ?? systemTimers;
  let running = false;
  const handle = timers.setInterval(() => {
    if (running) return;
    running = true;
    store
      .verify()
      .then((report) => options.onReport?.(report))
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  }, options.intervalMs);
  return {
    stop(): void {
      timers.clearInterval(handle);
    },
  };
}
