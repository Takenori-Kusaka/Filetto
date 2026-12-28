import { describe, expect, it } from 'vitest';
import { startPeriodicScan } from '../../src/ingest/index.js';
import type { ScanReport } from '../../src/ingest/index.js';

const INTERVAL_MS = 12_345;

function reportOf(startedAt: string): ScanReport {
  return { startedAt, added: [], updated: [], removed: [], moved: [], deferred: [], failed: [] };
}

/** Lets every already settled promise run its continuations. */
async function flush(): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

interface Registered {
  readonly id: object;
  readonly fn: () => void;
  readonly ms: number;
}

/** One-shot timers fired by hand. */
class FakeTimers {
  /** Every registration so far, including fired and cleared ones */
  readonly registered: Registered[] = [];
  /** Registrations neither fired nor cleared */
  waiting: Registered[] = [];

  setTimeout(fn: () => void, ms: number): unknown {
    const entry: Registered = { id: {}, fn, ms };
    this.registered.push(entry);
    this.waiting.push(entry);
    return entry.id;
  }

  clearTimeout(id: unknown): void {
    this.waiting = this.waiting.filter((entry) => entry.id !== id);
  }

  async fire(): Promise<void> {
    const entry = this.waiting.shift();
    if (entry === undefined) throw new Error('no timer is waiting');
    entry.fn();
    await flush();
  }
}

/** A catalog whose scans finish only when the test says so. */
class FakeCatalog {
  readonly calls: PromiseWithResolvers[] = [];

  scan(): Promise<ScanReport> {
    let resolve!: (report: ScanReport) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<ScanReport>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    this.calls.push({ resolve, reject });
    return promise;
  }

  async finish(index: number, report: ScanReport = reportOf(`scan-${index}`)): Promise<void> {
    this.call(index).resolve(report);
    await flush();
  }

  async fail(index: number, error: unknown): Promise<void> {
    this.call(index).reject(error);
    await flush();
  }

  private call(index: number): PromiseWithResolvers {
    const call = this.calls[index];
    if (call === undefined) throw new Error(`scan ${index} has not started`);
    return call;
  }
}

interface PromiseWithResolvers {
  readonly resolve: (report: ScanReport) => void;
  readonly reject: (error: unknown) => void;
}

function start(): {
  catalog: FakeCatalog;
  timers: FakeTimers;
  reports: ScanReport[];
  errors: unknown[];
  periodic: { stop(): Promise<void> };
} {
  const catalog = new FakeCatalog();
  const timers = new FakeTimers();
  const reports: ScanReport[] = [];
  const errors: unknown[] = [];
  const periodic = startPeriodicScan({
    catalog,
    intervalMs: INTERVAL_MS,
    onReport: (report: ScanReport) => {
      reports.push(report);
    },
    onError: (error: unknown) => {
      errors.push(error);
    },
    timers,
  });
  return { catalog, timers, reports, errors, periodic };
}

describe('定期の走査(startPeriodicScan)', () => {
  it('F-002/AC-42 始めるとすぐに 1 回走り、終わるまで次の回を予約しない', async () => {
    const { catalog, timers } = start();
    await flush();

    expect(catalog.calls).toHaveLength(1);
    expect(timers.registered).toHaveLength(0);
  });

  it('F-002/AC-42 走査が終わってから intervalMs 後に次が走り、それを繰り返す', async () => {
    const { catalog, timers } = start();
    await flush();

    for (let round = 0; round < 3; round += 1) {
      await catalog.finish(round);
      expect(timers.waiting.map((entry) => entry.ms)).toEqual([INTERVAL_MS]);
      expect(catalog.calls).toHaveLength(round + 1);

      await timers.fire();
      expect(catalog.calls).toHaveLength(round + 2);
      // The scan of this round is still running: the next one must not be scheduled yet
      expect(timers.waiting).toHaveLength(0);
    }
  });

  it('F-002/AC-42 走査のたびに、その報告で onReport を呼ぶ', async () => {
    const { catalog, timers, reports, errors } = start();
    await flush();
    const first = reportOf('first');
    const second = reportOf('second');

    await catalog.finish(0, first);
    expect(reports).toEqual([first]);
    await timers.fire();
    await catalog.finish(1, second);

    expect(reports).toEqual([first, second]);
    expect(errors).toEqual([]);
  });

  it('F-002/AC-42 走査が失敗すると onError を呼び、intervalMs 後に次の回を続ける', async () => {
    const { catalog, timers, reports, errors } = start();
    await flush();
    const failure = new Error('scan failed');

    await catalog.fail(0, failure);
    expect(errors).toEqual([failure]);
    expect(errors[0]).toBe(failure);
    expect(reports).toEqual([]);
    expect(timers.waiting.map((entry) => entry.ms)).toEqual([INTERVAL_MS]);

    await timers.fire();
    await catalog.finish(1);
    expect(reports).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  it('F-002/AC-42 onReport・onError を渡さなくても、失敗の後に次の回が走る', async () => {
    const catalog = new FakeCatalog();
    const timers = new FakeTimers();
    startPeriodicScan({ catalog, intervalMs: INTERVAL_MS, timers });
    await flush();

    await catalog.fail(0, new Error('scan failed'));
    await timers.fire();
    await catalog.finish(1);
    await timers.fire();

    expect(catalog.calls).toHaveLength(3);
  });

  it('F-002/AC-42 次の回を待つ間に stop() すると、予約を取り消し、その後は走らない', async () => {
    const { catalog, timers, periodic } = start();
    await flush();
    await catalog.finish(0);

    await periodic.stop();

    expect(timers.waiting).toHaveLength(0);
    // Even a callback that slips through after the cancellation must not scan
    for (const entry of timers.registered) entry.fn();
    await flush();
    expect(catalog.calls).toHaveLength(1);
  });

  it.each([
    ['成功', (catalog: FakeCatalog) => catalog.finish(0)],
    ['失敗', (catalog: FakeCatalog) => catalog.fail(0, new Error('scan failed'))],
  ] as ReadonlyArray<readonly [string, (catalog: FakeCatalog) => Promise<void>]>)(
    'F-002/AC-42 走査の途中の stop() は、その終わり(%s)を待ってから解決し、その後は走らない',
    async (_label, end) => {
      const { catalog, timers, periodic } = start();
      await flush();
      let stopped = false;

      const stopping = periodic.stop().then(() => {
        stopped = true;
      });
      await flush();
      expect(stopped).toBe(false);

      await end(catalog);
      await stopping;
      expect(stopped).toBe(true);
      expect(timers.waiting).toHaveLength(0);
      expect(catalog.calls).toHaveLength(1);
    },
  );
});
