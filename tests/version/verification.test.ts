import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openVersionStore, startPeriodicVerification } from '../../src/version/index.js';
import type {
  CorruptedVersion,
  VerificationReport,
  VersionRecord,
  VersionStore,
} from '../../src/version/index.js';

const encoder = new TextEncoder();
const LONG_TIMEOUT_MS = 60_000;
const MIB = 1024 * 1024;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function sha256Hex(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

function sameBytes(actual: Uint8Array, expected: Uint8Array): boolean {
  return Buffer.compare(Buffer.from(actual), Buffer.from(expected)) === 0;
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`no item at index ${index} (length ${items.length})`);
  }
  return item;
}

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...walkFiles(full));
    } else if (entry.isFile()) {
      found.push(full);
    }
  }
  return found;
}

/** Files under `repo/.lore/` whose path contains `/pack/`. */
function packFiles(storagePath: string): string[] {
  return walkFiles(path.join(storagePath, 'repo', '.lore')).filter((file) =>
    file.split(path.sep).join('/').includes('/pack/'),
  );
}

/** Zero the middle 4096 bytes of every pack file larger than 8192 bytes. Returns the number of files changed. */
function corruptPackFiles(storagePath: string): number {
  let changed = 0;
  for (const file of packFiles(storagePath)) {
    const size = fs.statSync(file).size;
    if (size <= 8192) {
      continue;
    }
    const fd = fs.openSync(file, 'r+');
    try {
      fs.writeSync(fd, Buffer.alloc(4096), 0, 4096, Math.floor(size / 2) - 2048);
    } finally {
      fs.closeSync(fd);
    }
    changed += 1;
  }
  return changed;
}

/** Delete every pack file. Returns the number of files deleted. */
function deletePackFiles(storagePath: string): number {
  const files = packFiles(storagePath);
  for (const file of files) {
    fs.rmSync(file, { force: true });
  }
  return files.length;
}

function identifiers(items: readonly CorruptedVersion[]): string[] {
  return items.map((item) => `${item.fileKey}\u0000${item.versionId}`);
}

function identifierOf(record: VersionRecord): string {
  return `${record.fileKey}\u0000${record.versionId}`;
}

function expectValidReasons(items: readonly CorruptedVersion[]): void {
  for (const item of items) {
    expect(['hash-mismatch', 'unreadable']).toContain(item.reason);
  }
}

async function waitUntil(condition: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('timed out while waiting for the condition');
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

describe('保管領域の検証', () => {
  let storagePath: string;
  let tempRoot: string;
  let opened: VersionStore[];
  let stoppers: Array<{ stop(): void }>;

  async function open(clock?: () => Date): Promise<VersionStore> {
    const store =
      clock === undefined
        ? await openVersionStore({ storagePath })
        : await openVersionStore({ storagePath, clock });
    opened.push(store);
    return store;
  }

  async function closeStore(store: VersionStore): Promise<void> {
    await store.close();
    opened = opened.filter((s) => s !== store);
  }

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-'));
    storagePath = path.join(tempRoot, 'store');
    opened = [];
    stoppers = [];
  });

  afterEach(async () => {
    for (const stopper of stoppers) {
      try {
        stopper.stop();
      } catch {
        // cleanup only
      }
    }
    stoppers = [];
    vi.restoreAllMocks();
    for (const store of opened) {
      try {
        await store.close();
      } catch {
        // cleanup only
      }
    }
    opened = [];
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('保管済みの各バージョンの照合', () => {
    it('F-001/AC-24 壊していない保管領域では、保管済みの 3 バージョンすべてを照合し、検出は無い', async () => {
      const store = await open();
      await store.save('file-a', encoder.encode('file-a version 1'));
      await store.save('file-a', encoder.encode('file-a version 2 上書き後'));
      await store.save('file-b', new Uint8Array(randomBytes(64 * 1024)));

      const report = await store.verify();

      expect(report.checked).toBe(3);
      expect(report.corrupted).toEqual([]);
      expect(report.removedTemporary).toEqual([]);
    });

    it('F-001/AC-24 何も保管していない保管領域では、照合したバージョンの数は 0', async () => {
      const store = await open();

      const report = await store.verify();

      expect(report.checked).toBe(0);
      expect(report.corrupted).toEqual([]);
      expect(report.removedTemporary).toEqual([]);
    });

    it('F-001/AC-24 deleteAll したファイルのバージョンは照合の数に入らない', async () => {
      const store = await open();
      await store.save('doomed', encoder.encode('doomed 1'));
      await store.save('doomed', encoder.encode('doomed 2'));
      await store.save('kept', encoder.encode('kept 1'));
      expect((await store.verify()).checked).toBe(3);

      expect(await store.deleteAll('doomed')).toBe(2);
      const report = await store.verify();

      expect(report.checked).toBe(1);
      expect(report.corrupted).toEqual([]);
    });

    it('F-001/AC-24 保管するたびに、照合したバージョンの数が増える(開き直した後も同じ)', async () => {
      const first = await open();
      await first.save('grow', encoder.encode('1'));
      expect((await first.verify()).checked).toBe(1);
      await first.save('grow', encoder.encode('2'));
      await first.save('grow-other', new Uint8Array(0));
      expect((await first.verify()).checked).toBe(3);
      await closeStore(first);

      const second = await open();
      const report = await second.verify();
      expect(report.checked).toBe(3);
      expect(report.corrupted).toEqual([]);
    });

    it('F-001/AC-24 検証の開始時刻は、注入した時刻(ISO 8601 UTC)になる', async () => {
      const fixed = new Date('2026-03-04T05:06:07.000Z');
      const store = await open(() => new Date(fixed.getTime()));
      await store.save('clocked', encoder.encode('clock'));

      const report = await store.verify();

      expect(report.startedAt).toMatch(ISO_UTC);
      expect(new Date(report.startedAt).getTime()).toBe(fixed.getTime());
    });

    it('F-001/AC-24 検証の後も、保管済みのバージョンの記録と内容は変わらない', async () => {
      const store = await open();
      const a = encoder.encode('unchanged A');
      const b = new Uint8Array(randomBytes(32 * 1024));
      const recordA = await store.save('same', a);
      const recordB = await store.save('same', b);

      await store.verify();

      const versions = await store.list('same');
      expect(versions).toEqual([recordA, recordB]);
      expect(versions.map((v) => v.contentHash)).toEqual([sha256Hex(a), sha256Hex(b)]);
      expect(sameBytes(await store.read('same', recordA.versionId), a)).toBe(true);
      expect(sameBytes(await store.read('same', recordB.versionId), b)).toBe(true);
    });
  });

  describe('壊れたバージョンの識別子の記録', () => {
    it(
      'F-001/AC-20 内容を壊したバージョンの識別子を検出し、記録に残す(開き直した後も読める)',
      async () => {
        const first = await open();
        const small = await first.save('small', encoder.encode('small content'));
        const big = await first.save('big', new Uint8Array(randomBytes(4 * MIB)));
        await closeStore(first);

        expect(corruptPackFiles(storagePath), 'no pack file was large enough to corrupt').toBeGreaterThan(0);

        const second = await open();
        const report = await second.verify();

        expect(report.checked).toBe(2);
        expect(identifiers(report.corrupted)).toContain(identifierOf(big));
        expectValidReasons(report.corrupted);
        // Nothing but stored versions may be reported.
        for (const id of identifiers(report.corrupted)) {
          expect([identifierOf(small), identifierOf(big)]).toContain(id);
        }
        expect(new Set(identifiers(report.corrupted)).size).toBe(report.corrupted.length);

        const log = await second.verificationLog();
        expect(log).toHaveLength(1);
        expect(at(log, 0)).toEqual(report);
        expect(identifiers(at(log, 0).corrupted)).toContain(identifierOf(big));
        await closeStore(second);

        const third = await open();
        const reopenedLog = await third.verificationLog();
        expect(reopenedLog).toHaveLength(1);
        expect(at(reopenedLog, 0)).toEqual(report);
        const found = at(reopenedLog, 0).corrupted.find(
          (item) => item.fileKey === 'big' && item.versionId === big.versionId,
        );
        expect(found).toBeDefined();
      },
      LONG_TIMEOUT_MS,
    );

    it(
      'F-001/AC-20 取り出せなくしたバージョンの識別子を検出し、記録に残す(開き直した後も読める)',
      async () => {
        const first = await open();
        const saved: VersionRecord[] = [
          await first.save('lost-a', new Uint8Array(randomBytes(MIB))),
          await first.save('lost-a', new Uint8Array(randomBytes(MIB))),
          await first.save('lost-b', new Uint8Array(randomBytes(MIB))),
        ];
        await closeStore(first);

        expect(deletePackFiles(storagePath), 'no pack file was found to delete').toBeGreaterThan(0);
        expect(packFiles(storagePath)).toEqual([]);

        const second = await open();
        const report = await second.verify();

        expect(report.checked).toBe(3);
        expect(report.corrupted).toHaveLength(3);
        expect([...identifiers(report.corrupted)].sort()).toEqual(saved.map(identifierOf).sort());
        expectValidReasons(report.corrupted);

        const log = await second.verificationLog();
        expect(log).toHaveLength(1);
        expect(at(log, 0)).toEqual(report);
        await closeStore(second);

        const third = await open();
        const reopenedLog = await third.verificationLog();
        expect(reopenedLog).toHaveLength(1);
        expect(at(reopenedLog, 0)).toEqual(report);
        expect([...identifiers(at(reopenedLog, 0).corrupted)].sort()).toEqual(
          saved.map(identifierOf).sort(),
        );
      },
      LONG_TIMEOUT_MS,
    );

    it(
      'F-001/AC-20 壊れたバージョンがあっても verify は例外を投げず、繰り返すたびに検出する',
      async () => {
        const first = await open();
        const big = await first.save('big', new Uint8Array(randomBytes(4 * MIB)));
        await closeStore(first);
        expect(corruptPackFiles(storagePath)).toBeGreaterThan(0);

        const second = await open();
        const reports: VerificationReport[] = [];
        for (let i = 0; i < 2; i += 1) {
          let thrown: unknown;
          try {
            reports.push(await second.verify());
          } catch (error) {
            thrown = error;
          }
          expect(thrown, 'verify() must not throw for a corrupted version').toBeUndefined();
        }

        expect(reports).toHaveLength(2);
        for (const report of reports) {
          expect(identifiers(report.corrupted)).toContain(identifierOf(big));
        }
        expect(await second.verificationLog()).toEqual(reports);
      },
      LONG_TIMEOUT_MS,
    );

    it(
      'F-001/AC-20 壊す前の検証の記録は検出なしで残り、壊した後の記録がその後ろに加わる(古い順)',
      async () => {
        const times = [
          new Date('2026-05-01T00:00:00.000Z'),
          new Date('2026-05-02T00:00:00.000Z'),
        ];
        const first = await open(() => new Date(at(times, 0).getTime()));
        const big = await first.save('big', new Uint8Array(randomBytes(4 * MIB)));
        const clean = await first.verify();
        expect(clean.checked).toBe(1);
        expect(clean.corrupted).toEqual([]);
        expect(await first.verificationLog()).toEqual([clean]);
        await closeStore(first);

        expect(corruptPackFiles(storagePath)).toBeGreaterThan(0);

        const second = await open(() => new Date(at(times, 1).getTime()));
        expect(await second.verificationLog()).toEqual([clean]);
        const broken = await second.verify();
        expect(identifiers(broken.corrupted)).toContain(identifierOf(big));

        const log = await second.verificationLog();
        expect(log).toHaveLength(2);
        expect(at(log, 0)).toEqual(clean);
        expect(at(log, 1)).toEqual(broken);
        expect(new Date(at(log, 0).startedAt).getTime()).toBe(at(times, 0).getTime());
        expect(new Date(at(log, 1).startedAt).getTime()).toBe(at(times, 1).getTime());
      },
      LONG_TIMEOUT_MS,
    );

    it('F-001/AC-20 検証していない保管領域の記録は空で、検証のたびに 1 件ずつ古い順で増える', async () => {
      const first = await open();
      expect(await first.verificationLog()).toEqual([]);

      await first.save('logged', encoder.encode('v1'));
      const report1 = await first.verify();
      expect(await first.verificationLog()).toEqual([report1]);

      await first.save('logged', encoder.encode('v2'));
      const report2 = await first.verify();
      expect(report1.checked).toBe(1);
      expect(report2.checked).toBe(2);
      expect(await first.verificationLog()).toEqual([report1, report2]);
      await closeStore(first);

      const second = await open();
      expect(await second.verificationLog()).toEqual([report1, report2]);
      const report3 = await second.verify();
      expect(await second.verificationLog()).toEqual([report1, report2, report3]);
    });
  });

  describe('.~loretemp の削除', () => {
    it('F-001/AC-21 残っている .~loretemp のファイルとディレクトリを消し、消した相対パスを返す', async () => {
      const store = await open();
      const content = encoder.encode('survives the cleanup 残る内容');
      const bigger = new Uint8Array(randomBytes(64 * 1024));
      const record1 = await store.save('survivor', content);
      const record2 = await store.save('survivor', bigger);

      const nestedFile = path.join(storagePath, 'repo', 'files', 'big.pdf.~loretemp');
      const tempDir = path.join(storagePath, 'repo', 'tmp.~loretemp');
      const rootFile = path.join(storagePath, 'x.~loretemp');
      fs.mkdirSync(path.dirname(nestedFile), { recursive: true });
      fs.writeFileSync(nestedFile, randomBytes(2048));
      fs.mkdirSync(path.join(tempDir, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(tempDir, 'part.bin'), randomBytes(1024));
      fs.writeFileSync(path.join(tempDir, 'sub', 'deep.bin'), 'deep');
      fs.writeFileSync(rootFile, 'leftover');

      const report = await store.verify();

      expect(fs.existsSync(nestedFile)).toBe(false);
      expect(fs.existsSync(tempDir)).toBe(false);
      expect(fs.existsSync(rootFile)).toBe(false);

      expect(report.removedTemporary).toEqual(
        expect.arrayContaining(['repo/files/big.pdf.~loretemp', 'repo/tmp.~loretemp', 'x.~loretemp']),
      );
      for (const removed of report.removedTemporary) {
        expect(removed).not.toContain('\\');
        expect(removed.endsWith('.~loretemp')).toBe(true);
        expect(path.isAbsolute(removed)).toBe(false);
      }

      expect(report.checked).toBe(2);
      expect(report.corrupted).toEqual([]);
      expect(await store.list('survivor')).toEqual([record1, record2]);
      expect(sameBytes(await store.read('survivor', record1.versionId), content)).toBe(true);
      expect(sameBytes(await store.read('survivor', record2.versionId), bigger)).toBe(true);

      const log = await store.verificationLog();
      expect(at(log, log.length - 1)).toEqual(report);

      // Nothing is left to remove on the next run.
      const again = await store.verify();
      expect(again.removedTemporary).toEqual([]);
      expect(again.checked).toBe(2);
      expect(again.corrupted).toEqual([]);
    });

    it('F-001/AC-21 名前が .~loretemp で終わらないファイルとディレクトリは消さない', async () => {
      const store = await open();
      const content = encoder.encode('kept version');
      const record = await store.save('kept', content);

      const filesDir = path.join(storagePath, 'repo', 'files');
      fs.mkdirSync(filesDir, { recursive: true });
      const keepDir = path.join(storagePath, 'loretemp-dir');
      fs.mkdirSync(keepDir, { recursive: true });
      const kept = [
        path.join(storagePath, 'keep.txt'),
        path.join(storagePath, 'loretemp'),
        path.join(storagePath, 'a.~loretemp.txt'),
        path.join(filesDir, 'keep.txt'),
        path.join(filesDir, 'a.~loretemp.txt'),
        path.join(keepDir, 'inside.txt'),
      ];
      for (const file of kept) {
        fs.writeFileSync(file, `keep ${path.basename(file)}`);
      }
      const doomed = path.join(storagePath, 'gone.~loretemp');
      fs.writeFileSync(doomed, 'gone');

      const report = await store.verify();

      for (const file of kept) {
        expect(fs.existsSync(file), `${file} must not be removed`).toBe(true);
        expect(fs.readFileSync(file, 'utf8')).toBe(`keep ${path.basename(file)}`);
      }
      expect(fs.existsSync(doomed)).toBe(false);
      expect(report.removedTemporary).toEqual(['gone.~loretemp']);
      expect(sameBytes(await store.read('kept', record.versionId), content)).toBe(true);
    });

    it('F-001/AC-21 閉じている間に残った .~loretemp も、開き直した後の検証で消す', async () => {
      const first = await open();
      const content = encoder.encode('before the leftover');
      const record = await first.save('reopened', content);
      await closeStore(first);

      const leftoverDir = path.join(storagePath, 'repo', 'tmp.~loretemp');
      fs.mkdirSync(leftoverDir, { recursive: true });
      fs.writeFileSync(path.join(leftoverDir, 'part.bin'), randomBytes(512));

      const second = await open();
      const report = await second.verify();

      expect(fs.existsSync(leftoverDir)).toBe(false);
      expect(report.removedTemporary).toContain('repo/tmp.~loretemp');
      expect(report.checked).toBe(1);
      expect(report.corrupted).toEqual([]);
      expect(sameBytes(await second.read('reopened', record.versionId), content)).toBe(true);
    });
  });

  describe('定期検証', () => {
    interface FakeTimers {
      readonly timers: {
        setInterval(handler: () => void, ms: number): unknown;
        clearInterval(handle: unknown): void;
      };
      readonly handle: object;
      readonly registered: Array<{ handler: () => void; ms: number }>;
      readonly cleared: unknown[];
    }

    function fakeTimers(): FakeTimers {
      const handle = { name: 'fake-interval-handle' };
      const registered: Array<{ handler: () => void; ms: number }> = [];
      const cleared: unknown[] = [];
      return {
        handle,
        registered,
        cleared,
        timers: {
          setInterval(handler: () => void, ms: number): unknown {
            registered.push({ handler, ms });
            return handle;
          },
          clearInterval(target: unknown): void {
            cleared.push(target);
          },
        },
      };
    }

    it('F-001/AC-24 定期検証は intervalMs の間隔で登録され、ハンドラのたびに検証が 1 回走って結果が onReport へ渡る', async () => {
      const store = await open();
      await store.save('periodic', encoder.encode('p1'));
      await store.save('periodic', encoder.encode('p2'));
      const verifySpy = vi.spyOn(store, 'verify');
      const fake = fakeTimers();
      const reports: VerificationReport[] = [];

      const running = startPeriodicVerification(store, {
        intervalMs: 3_600_000,
        onReport: (report) => {
          reports.push(report);
        },
        timers: fake.timers,
      });
      stoppers.push(running);

      expect(fake.registered).toHaveLength(1);
      expect(at(fake.registered, 0).ms).toBe(3_600_000);
      expect(fake.cleared).toEqual([]);

      for (let round = 1; round <= 3; round += 1) {
        const callsBefore = verifySpy.mock.calls.length;
        const reportsBefore = reports.length;
        const logBefore = (await store.verificationLog()).length;

        const returned: unknown = at(fake.registered, 0).handler();
        expect(returned).toBeUndefined();
        await waitUntil(() => reports.length > reportsBefore);

        expect(verifySpy.mock.calls.length).toBe(callsBefore + 1);
        expect(reports.length).toBe(reportsBefore + 1);
        const report = at(reports, reports.length - 1);
        expect(report.checked).toBe(2);
        expect(report.corrupted).toEqual([]);
        const log = await store.verificationLog();
        expect(log).toHaveLength(logBefore + 1);
        expect(at(log, log.length - 1)).toEqual(report);
      }
      expect(fake.registered).toHaveLength(1);
    });

    it(
      'F-001/AC-20 定期検証は、壊れたバージョンの識別子を onReport と記録へ渡す',
      async () => {
        const first = await open();
        const big = await first.save('big', new Uint8Array(randomBytes(4 * MIB)));
        await closeStore(first);
        expect(corruptPackFiles(storagePath)).toBeGreaterThan(0);

        const store = await open();
        const fake = fakeTimers();
        const reports: VerificationReport[] = [];
        const running = startPeriodicVerification(store, {
          intervalMs: 1000,
          onReport: (report) => {
            reports.push(report);
          },
          timers: fake.timers,
        });
        stoppers.push(running);

        const reportsBefore = reports.length;
        at(fake.registered, 0).handler();
        await waitUntil(() => reports.length > reportsBefore);

        const report = at(reports, reports.length - 1);
        expect(identifiers(report.corrupted)).toContain(identifierOf(big));
        const log = await store.verificationLog();
        expect(at(log, log.length - 1)).toEqual(report);
      },
      LONG_TIMEOUT_MS,
    );

    it('F-001/AC-21 定期検証は、残っている .~loretemp を消す', async () => {
      const store = await open();
      await store.save('periodic', encoder.encode('p1'));
      const leftover = path.join(storagePath, 'x.~loretemp');
      fs.writeFileSync(leftover, 'leftover');
      const fake = fakeTimers();
      const reports: VerificationReport[] = [];
      const running = startPeriodicVerification(store, {
        intervalMs: 1000,
        onReport: (report) => {
          reports.push(report);
        },
        timers: fake.timers,
      });
      stoppers.push(running);

      at(fake.registered, 0).handler();
      await waitUntil(() => reports.some((report) => report.removedTemporary.includes('x.~loretemp')));

      expect(fs.existsSync(leftover)).toBe(false);
    });

    it('F-001/AC-24 stop() は、setInterval が返したハンドルで clearInterval を呼ぶ', async () => {
      const store = await open();
      const fake = fakeTimers();

      const running = startPeriodicVerification(store, { intervalMs: 500, timers: fake.timers });

      expect(fake.registered).toHaveLength(1);
      expect(at(fake.registered, 0).ms).toBe(500);
      expect(fake.cleared).toEqual([]);

      running.stop();

      expect(fake.cleared).toHaveLength(1);
      expect(at(fake.cleared, 0)).toBe(fake.handle);
    });

    it('F-001/AC-24 onReport を省いても、ハンドラのたびに検証が走って記録が増える', async () => {
      const store = await open();
      await store.save('silent', encoder.encode('s1'));
      const fake = fakeTimers();
      const running = startPeriodicVerification(store, { intervalMs: 250, timers: fake.timers });
      stoppers.push(running);

      const logBefore = (await store.verificationLog()).length;
      at(fake.registered, 0).handler();

      let logLength = logBefore;
      const deadline = Date.now() + 30_000;
      while (logLength <= logBefore && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 10);
        });
        logLength = (await store.verificationLog()).length;
      }
      expect(logLength).toBe(logBefore + 1);
    });

    it('F-001/AC-24 timers を省くと、実際の時間の間隔で検証が走り、stop() で止まる', async () => {
      const store = await open();
      await store.save('real', encoder.encode('r1'));
      const reports: VerificationReport[] = [];

      const running = startPeriodicVerification(store, {
        intervalMs: 20,
        onReport: (report) => {
          reports.push(report);
        },
      });
      stoppers.push(running);

      await waitUntil(() => reports.length >= 1);
      running.stop();

      expect(at(reports, 0).checked).toBe(1);
      expect(at(reports, 0).corrupted).toEqual([]);
    });
  });
});
