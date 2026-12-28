import type { Catalog, ScanReport } from './catalog.js';

interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

const systemTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as NodeJS.Timeout),
};

/** すぐに 1 回、その後は前の走査が終わってから intervalMs ごとに走査する(F-002 基準42) */
export function startPeriodicScan(options: {
  readonly catalog: Pick<Catalog, 'scan'>;
  readonly intervalMs: number;
  readonly onReport?: (report: ScanReport) => void;
  readonly onError?: (error: unknown) => void;
  readonly timers?: Timers;
}): { stop(): Promise<void> } {
  const timers = options.timers ?? systemTimers;
  let stopped = false;
  let timer: unknown;
  let running: Promise<void> = Promise.resolve();

  const run = (): void => {
    if (stopped) return;
    running = (async () => {
      try {
        const report = await options.catalog.scan();
        options.onReport?.(report);
      } catch (error) {
        options.onError?.(error);
      }
      if (!stopped) timer = timers.setTimeout(run, options.intervalMs);
    })();
  };
  run();

  return Object.freeze({
    async stop(): Promise<void> {
      stopped = true;
      if (timer !== undefined) timers.clearTimeout(timer);
      await running;
    },
  });
}
