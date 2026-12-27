import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Retention } from '../../src/config/retention.js';
import { openFileKeys } from '../../src/files/index.js';
import type { FileKeys } from '../../src/files/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { TrashError, openTrash, startRetentionSweep, sweepExpired } from '../../src/trash/index.js';
import type { SweepReport, Trash, TrashItem } from '../../src/trash/index.js';
import { openVersionStore } from '../../src/version/index.js';
import type { VersionStore } from '../../src/version/index.js';

const A_CONTENT = 'content of docs/a.txt \u2014 zzq-6\n';
const B_CONTENT = 'content of docs/b.txt\n';
const C_CONTENT = 'content of docs/sub/c.txt\n';
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const THIRTY_DAYS: Retention = { kind: 'days', days: 30 };
const UNLIMITED: Retention = { kind: 'unlimited' };
const LONG_TIMEOUT_MS = 60_000;
const encoder = new TextEncoder();

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Every directory and file below `root` (relative path, '/' separated) with the hash of each file. */
function snapshot(root: string): string[] {
  const lines: string[] = [];
  function walk(directory: string, prefix: string): void {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
      const absolute = path.join(directory, dirent.name);
      if (dirent.isDirectory()) {
        lines.push(`dir  ${relative}`);
        walk(absolute, relative);
      } else {
        lines.push(`file ${relative} ${sha256(fs.readFileSync(absolute))}`);
      }
    }
  }
  walk(root, '');
  return lines.sort();
}

/** Hashes of every file below `root`, sorted. */
function hashesUnder(root: string): string[] {
  return snapshot(root)
    .filter((line) => line.startsWith('file '))
    .map((line) => line.slice(line.lastIndexOf(' ') + 1))
    .sort();
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`no item at index ${index} (length ${items.length})`);
  }
  return item;
}

/** The call must reject (or throw); returns what was thrown. */
async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must fail, but it succeeded');
}

/** Lets already queued callbacks run (no fixed delay). */
async function settle(rounds = 3): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

interface FakeVersions {
  readonly store: VersionStore;
  /** fileKeys passed to deleteAll, in call order */
  readonly deleteAllCalls: string[];
}

/** A VersionStore that only records deleteAll; `onDeleteAll` decides the result of each call. */
function fakeVersions(onDeleteAll: (fileKey: string) => Promise<number> = () => Promise.resolve(0)): FakeVersions {
  const deleteAllCalls: string[] = [];
  const unexpected = (name: string) => (): Promise<never> =>
    Promise.reject(new Error(`the fake VersionStore does not expect ${name}()`));
  const store: VersionStore = {
    save: unexpected('save'),
    list: unexpected('list'),
    read: unexpected('read'),
    deleteAll(fileKey: string): Promise<number> {
      deleteAllCalls.push(fileKey);
      return onDeleteAll(fileKey);
    },
    verify: unexpected('verify'),
    verificationLog: unexpected('verificationLog'),
    close: () => Promise.resolve(),
  };
  return { store, deleteAllCalls };
}

describe('保持期間を過ぎた項目の削除(sweepExpired・startRetentionSweep)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledgerPath: string;
  let ledgers: Ledger[];
  let stores: VersionStore[];
  let stoppers: Array<{ stop(): void }>;
  let now: Date;

  function clock(): Date {
    return new Date(now.getTime());
  }

  function setNow(ms: number): void {
    now = new Date(ms);
  }

  function newLedger(): Ledger {
    const ledger = openLedger({ path: ledgerPath });
    ledgers.push(ledger);
    return ledger;
  }

  interface Fixture {
    readonly ledger: Ledger;
    readonly fileKeys: FileKeys;
    readonly trash: Trash;
  }

  async function makeFixture(): Promise<Fixture> {
    const ledger = newLedger();
    const fileKeys = openFileKeys(ledger);
    const source = await openSourceRoot(sourceDir);
    const trash = await openTrash({ source, trashPath: trashDir, ledger, clock, fileKeys });
    return { ledger, fileKeys, trash };
  }

  /** Moves the file to the trash at the given time; returns a copy of the item. */
  async function deleteAt(trash: Trash, relativePath: string, ms: number): Promise<TrashItem> {
    setNow(ms);
    return { ...(await trash.moveToTrash(relativePath)) };
  }

  function sweep(ledger: Ledger, versions: VersionStore, retention: Retention = THIRTY_DAYS): Promise<SweepReport> {
    return sweepExpired({ trashPath: trashDir, ledger, versions, retention, clock });
  }

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-sweep-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    ledgerPath = path.join(tempRoot, 'ledger', 'ledger.db');
    fs.mkdirSync(path.join(sourceDir, 'docs', 'sub'), { recursive: true });
    fs.mkdirSync(trashDir);
    fs.mkdirSync(path.dirname(ledgerPath));
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'b.txt'), B_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'sub', 'c.txt'), C_CONTENT);
    ledgers = [];
    stores = [];
    stoppers = [];
    now = new Date(T0);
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
    await settle();
    for (const store of stores) {
      try {
        await store.close();
      } catch {
        // cleanup only
      }
    }
    stores = [];
    for (const ledger of ledgers) {
      try {
        ledger.close();
      } catch {
        // cleanup only
      }
    }
    ledgers = [];
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('1 回の巡回(sweepExpired)', () => {
    describe('[19] 保持期間を経過した項目', () => {
      it('F-001/AC-7 削除から 30 日ちょうど経過した項目と、それより古い項目は消える(実体・list から無くなり、purged に在る)', async () => {
        const { ledger, trash } = await makeFixture();
        const older = await deleteAt(trash, 'docs/a.txt', T0 - 10 * DAY_MS);
        const exact = await deleteAt(trash, 'docs/b.txt', T0);
        expect(hashesUnder(trashDir)).toEqual([sha256(A_CONTENT), sha256(B_CONTENT)].sort());
        setNow(T0 + 30 * DAY_MS);

        const report = await sweep(ledger, fakeVersions().store);

        expect(hashesUnder(trashDir)).toEqual([]);
        expect(await trash.list()).toEqual([]);
        expect(report.purged).toHaveLength(2);
        expect(report.purged).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: older.id, originalPath: 'docs/a.txt' }),
            expect.objectContaining({ id: exact.id, originalPath: 'docs/b.txt' }),
          ]),
        );
        expect(report.failed).toEqual([]);
      });
    });

    describe('[20] 経過していない項目', () => {
      it('F-001/AC-7 削除から 29 日と 23 時間 59 分の項目は消えない(実体も項目も残り、purged に無い)', async () => {
        const { ledger, trash } = await makeFixture();
        const item = await deleteAt(trash, 'docs/a.txt', T0);
        setNow(T0 + 30 * DAY_MS - MINUTE_MS);

        const report = await sweep(ledger, fakeVersions().store);

        expect(report.purged).toEqual([]);
        expect(report.failed).toEqual([]);
        expect(await trash.list()).toEqual([item]);
        expect(hashesUnder(trashDir)).toEqual([sha256(A_CONTENT)]);
      });

      it('F-001/AC-7 同じ巡回で、経過した項目だけが消える', async () => {
        const { ledger, trash } = await makeFixture();
        const expired = await deleteAt(trash, 'docs/a.txt', T0);
        const fresh = await deleteAt(trash, 'docs/b.txt', T0 + MINUTE_MS);
        setNow(T0 + 30 * DAY_MS);

        const report = await sweep(ledger, fakeVersions().store);

        expect(report.purged.map((entry) => entry.id)).toEqual([expired.id]);
        expect(at(report.purged, 0).originalPath).toBe('docs/a.txt');
        expect(report.failed).toEqual([]);
        expect(await trash.list()).toEqual([fresh]);
        expect(hashesUnder(trashDir)).toEqual([sha256(B_CONTENT)]);
      });
    });

    describe('[21] バージョンの削除', () => {
      it('F-001/AC-7 消す項目に fileKey が在るとき、versions.deleteAll(その fileKey)が呼ばれ、purged の versions はその戻り値', async () => {
        const { ledger, fileKeys, trash } = await makeFixture();
        const key = fileKeys.assign('docs/a.txt');
        const item = await deleteAt(trash, 'docs/a.txt', T0);
        const versions = fakeVersions(() => Promise.resolve(3));
        setNow(T0 + 31 * DAY_MS);

        const report = await sweep(ledger, versions.store);

        expect(versions.deleteAllCalls).toEqual([key]);
        expect(report.purged).toEqual([{ id: item.id, originalPath: 'docs/a.txt', versions: 3 }]);
        expect(report.failed).toEqual([]);
      });

      it('F-001/AC-7 fileKey の無い項目では deleteAll を呼ばず、versions は 0', async () => {
        const { ledger, trash } = await makeFixture();
        const item = await deleteAt(trash, 'docs/a.txt', T0);
        const versions = fakeVersions(() => Promise.resolve(3));
        setNow(T0 + 31 * DAY_MS);

        const report = await sweep(ledger, versions.store);

        expect(versions.deleteAllCalls).toEqual([]);
        expect(report.purged).toEqual([{ id: item.id, originalPath: 'docs/a.txt', versions: 0 }]);
      });

      it('F-001/AC-7 fileKey の在る項目と無い項目が混ざるとき、fileKey の在る項目の分だけ deleteAll を呼ぶ', async () => {
        const { ledger, fileKeys, trash } = await makeFixture();
        const keyB = fileKeys.assign('docs/b.txt');
        const withoutKey = await deleteAt(trash, 'docs/a.txt', T0);
        const withKey = await deleteAt(trash, 'docs/b.txt', T0);
        const versions = fakeVersions(() => Promise.resolve(5));
        setNow(T0 + 31 * DAY_MS);

        const report = await sweep(ledger, versions.store);

        expect(versions.deleteAllCalls).toEqual([keyB]);
        expect(report.purged).toHaveLength(2);
        expect(report.purged).toEqual(
          expect.arrayContaining([
            { id: withoutKey.id, originalPath: 'docs/a.txt', versions: 0 },
            { id: withKey.id, originalPath: 'docs/b.txt', versions: 5 },
          ]),
        );
      });
    });

    describe('[22] 消した項目は復元できない', () => {
      it('F-001/AC-7 消した項目の restore は TrashError(not-found)で、原本ディレクトリには何も現れない', async () => {
        const { ledger, trash } = await makeFixture();
        const item = await deleteAt(trash, 'docs/a.txt', T0);
        setNow(T0 + 30 * DAY_MS);
        const report = await sweep(ledger, fakeVersions().store);
        expect(report.purged.map((entry) => entry.id)).toEqual([item.id]);
        const sourceBefore = snapshot(sourceDir);

        const error = await rejection(() => trash.restore(item.id));

        expect(error).toBeInstanceOf(TrashError);
        expect((error as TrashError).code).toBe('not-found');
        expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
        expect(snapshot(sourceDir)).toEqual(sourceBefore);
      });
    });

    describe('[23] 無期限', () => {
      it('F-001/AC-9 保持期間が無期限のとき、100 年後でも何も消えず、purged と failed は空で、deleteAll は呼ばれない', async () => {
        const { ledger, fileKeys, trash } = await makeFixture();
        fileKeys.assign('docs/a.txt');
        const withKey = await deleteAt(trash, 'docs/a.txt', T0);
        const withoutKey = await deleteAt(trash, 'docs/b.txt', T0 + MINUTE_MS);
        const versions = fakeVersions(() => Promise.resolve(1));
        const trashBefore = snapshot(trashDir);
        setNow(Date.parse('2126-01-01T00:00:00.000Z'));

        const report = await sweep(ledger, versions.store, UNLIMITED);

        expect(report.purged).toEqual([]);
        expect(report.failed).toEqual([]);
        expect(versions.deleteAllCalls).toEqual([]);
        const remaining = [...(await trash.list())];
        expect(remaining).toHaveLength(2);
        expect(remaining).toEqual(expect.arrayContaining([withKey, withoutKey]));
        expect(snapshot(trashDir)).toEqual(trashBefore);
        expect(hashesUnder(trashDir)).toEqual([sha256(A_CONTENT), sha256(B_CONTENT)].sort());
      });
    });

    describe('[24] バージョンを消せなかった項目', () => {
      it('F-001/AC-7 deleteAll が例外を投げた項目は残り(実体・項目)、failed に在って purged に無い。ほかの経過した項目は消える', async () => {
        const { ledger, fileKeys, trash } = await makeFixture();
        const keyA = fileKeys.assign('docs/a.txt');
        const keyB = fileKeys.assign('docs/b.txt');
        const failing = await deleteAt(trash, 'docs/a.txt', T0);
        const passing = await deleteAt(trash, 'docs/b.txt', T0 + MINUTE_MS);
        const versions = fakeVersions((fileKey) =>
          fileKey === keyA ? Promise.reject(new Error('the storage is unavailable (zzq)')) : Promise.resolve(2),
        );
        setNow(T0 + 40 * DAY_MS);

        const report = await sweep(ledger, versions.store);

        expect([...versions.deleteAllCalls].sort()).toEqual([keyA, keyB].sort());
        expect(report.failed.map((entry) => entry.id)).toEqual([failing.id]);
        expect(typeof at(report.failed, 0).reason).toBe('string');
        expect(report.purged).toEqual([{ id: passing.id, originalPath: 'docs/b.txt', versions: 2 }]);
        expect(await trash.list()).toEqual([failing]);
        expect(hashesUnder(trashDir)).toEqual([sha256(A_CONTENT)]);
      });

      it('F-001/AC-7 次の巡回で deleteAll が成功すれば、残っていた項目は消える', async () => {
        const { ledger, fileKeys, trash } = await makeFixture();
        const key = fileKeys.assign('docs/a.txt');
        const item = await deleteAt(trash, 'docs/a.txt', T0);
        let available = false;
        const versions = fakeVersions(() =>
          available ? Promise.resolve(4) : Promise.reject(new Error('the storage is unavailable (zzq)')),
        );
        setNow(T0 + 40 * DAY_MS);
        const first = await sweep(ledger, versions.store);
        expect(first.failed.map((entry) => entry.id)).toEqual([item.id]);
        expect(first.purged).toEqual([]);
        expect(await trash.list()).toEqual([item]);

        available = true;
        setNow(T0 + 40 * DAY_MS + MINUTE_MS);
        const second = await sweep(ledger, versions.store);

        expect(versions.deleteAllCalls).toEqual([key, key]);
        expect(second.purged).toEqual([{ id: item.id, originalPath: 'docs/a.txt', versions: 4 }]);
        expect(second.failed).toEqual([]);
        expect(await trash.list()).toEqual([]);
        expect(hashesUnder(trashDir)).toEqual([]);
      });
    });

    describe('[25] 原本ディレクトリには触れない', () => {
      it('F-001/AC-7 巡回の前後で原本ディレクトリのスナップショットが一致し、経過していない項目の実体の内容も変わらない', async () => {
        const { ledger, fileKeys, trash } = await makeFixture();
        fileKeys.assign('docs/a.txt');
        await deleteAt(trash, 'docs/a.txt', T0);
        const fresh = await deleteAt(trash, 'docs/b.txt', T0 + 5 * DAY_MS);
        // A new file placed at the path of the expired item must stay as it is.
        fs.writeFileSync(sourceFile('docs/a.txt'), 'a new file at docs/a.txt\n');
        const sourceBefore = snapshot(sourceDir);
        setNow(T0 + 30 * DAY_MS);

        const report = await sweep(ledger, fakeVersions(() => Promise.resolve(1)).store);

        expect(report.purged).toHaveLength(1);
        expect(snapshot(sourceDir)).toEqual(sourceBefore);
        expect(await trash.list()).toEqual([fresh]);
        expect(hashesUnder(trashDir)).toEqual([sha256(B_CONTENT)]);
      });
    });

    describe('[26] 報告', () => {
      it('Task-6 戻り値の at は、clock の値の ISO 文字列', async () => {
        const { ledger, trash } = await makeFixture();
        await deleteAt(trash, 'docs/a.txt', T0);
        setNow(Date.parse('2026-03-04T05:06:07.089Z'));

        const report = await sweep(ledger, fakeVersions().store);

        expect(report.at).toBe('2026-03-04T05:06:07.089Z');
      });

      it('Task-6 消すものが無い巡回は、purged と failed が空の報告を返す', async () => {
        const { ledger, trash } = await makeFixture();
        const item = await deleteAt(trash, 'docs/a.txt', T0);
        setNow(T0 + DAY_MS);

        const report = await sweep(ledger, fakeVersions().store);

        expect(report).toEqual({ at: new Date(T0 + DAY_MS).toISOString(), purged: [], failed: [] });
        expect(await trash.list()).toEqual([item]);
      });

      it('Task-6 ゴミ箱が空の巡回も、purged と failed が空の報告を返す', async () => {
        const { ledger, trash } = await makeFixture();
        expect(await trash.list()).toEqual([]);
        setNow(T0 + 365 * DAY_MS);

        const report = await sweep(ledger, fakeVersions().store);

        expect(report).toEqual({ at: new Date(T0 + 365 * DAY_MS).toISOString(), purged: [], failed: [] });
      });
    });

    describe('[27] 本物の VersionStore', () => {
      it(
        'F-001/AC-7 バージョンを 2 つ保管したファイルを削除し、保持期間を過ぎてから巡回すると、versions.list が空になり、purged の versions は 2',
        async () => {
          const { ledger, fileKeys, trash } = await makeFixture();
          const versions = await openVersionStore({ storagePath: path.join(tempRoot, 'store'), clock });
          stores.push(versions);
          const key = fileKeys.assign('docs/a.txt');
          await versions.save(key, encoder.encode('first content of docs/a.txt\n'));
          await versions.save(key, encoder.encode(A_CONTENT));
          expect(await versions.list(key)).toHaveLength(2);
          const item = await deleteAt(trash, 'docs/a.txt', T0);
          setNow(T0 + 30 * DAY_MS);

          const report = await sweep(ledger, versions);

          expect(report.failed).toEqual([]);
          expect(report.purged).toHaveLength(1);
          expect(at(report.purged, 0)).toEqual({ id: item.id, originalPath: 'docs/a.txt', versions: 2 });
          expect(await versions.list(key)).toEqual([]);
          expect(await trash.list()).toEqual([]);
          expect(hashesUnder(trashDir)).toEqual([]);
        },
        LONG_TIMEOUT_MS,
      );
    });
  });

  describe('定期の巡回(startRetentionSweep)', () => {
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

    interface ReportSink {
      readonly reports: SweepReport[];
      readonly onReport: (report: SweepReport) => void;
      /** Resolves once `count` reports have arrived and the sweep that sent the last one has wound up. */
      reached(count: number): Promise<void>;
    }

    function reportSink(): ReportSink {
      const reports: SweepReport[] = [];
      const waiters: Array<{ count: number; resolve: () => void }> = [];
      return {
        reports,
        onReport(report: SweepReport): void {
          reports.push(report);
          for (const waiter of waiters.splice(0)) {
            if (reports.length >= waiter.count) waiter.resolve();
            else waiters.push(waiter);
          }
        },
        async reached(count: number): Promise<void> {
          if (reports.length < count) {
            await new Promise<void>((resolve) => {
              waiters.push({ count, resolve });
            });
          }
          await settle();
        },
      };
    }

    function start(
      ledger: Ledger,
      versions: VersionStore,
      fake: FakeTimers,
      sink: ReportSink,
      options: { retention?: Retention; intervalMs?: number; clock?: () => Date } = {},
    ): { stop(): void } {
      const running = startRetentionSweep({
        trashPath: trashDir,
        ledger,
        versions,
        retention: options.retention ?? THIRTY_DAYS,
        intervalMs: options.intervalMs ?? 3_600_000,
        clock: options.clock ?? clock,
        onReport: sink.onReport,
        timers: fake.timers,
      });
      stoppers.push(running);
      return running;
    }

    describe('[28] 始めた時点の巡回と登録', () => {
      it('F-001/AC-7 始めた時点で巡回が 1 回走り、経過した項目がタイマーを進めなくても消え、onReport が 1 回呼ばれる', async () => {
        const { ledger, fileKeys, trash } = await makeFixture();
        const key = fileKeys.assign('docs/a.txt');
        const expired = await deleteAt(trash, 'docs/a.txt', T0);
        const fresh = await deleteAt(trash, 'docs/b.txt', T0 + 10 * DAY_MS);
        const versions = fakeVersions(() => Promise.resolve(2));
        const fake = fakeTimers();
        const sink = reportSink();
        setNow(T0 + 30 * DAY_MS);

        start(ledger, versions.store, fake, sink);
        await sink.reached(1);

        expect(sink.reports).toHaveLength(1);
        expect(at(sink.reports, 0)).toEqual({
          at: new Date(T0 + 30 * DAY_MS).toISOString(),
          purged: [{ id: expired.id, originalPath: 'docs/a.txt', versions: 2 }],
          failed: [],
        });
        expect(versions.deleteAllCalls).toEqual([key]);
        expect(await trash.list()).toEqual([fresh]);
        expect(hashesUnder(trashDir)).toEqual([sha256(B_CONTENT)]);
      });

      it('Task-6 timers.setInterval が intervalMs で 1 回登録される', async () => {
        const { ledger } = await makeFixture();
        const fake = fakeTimers();
        const sink = reportSink();

        start(ledger, fakeVersions().store, fake, sink, { intervalMs: 900_000 });
        await sink.reached(1);

        expect(fake.registered).toHaveLength(1);
        expect(at(fake.registered, 0).ms).toBe(900_000);
        expect(fake.cleared).toEqual([]);
      });
    });

    describe('[29] 登録された handler', () => {
      it('Task-6 handler を呼ぶたびに巡回が 1 回走り、onReport の回数が 1 ずつ増える', async () => {
        const { ledger, trash } = await makeFixture();
        const item = await deleteAt(trash, 'docs/a.txt', T0);
        const fake = fakeTimers();
        const sink = reportSink();
        setNow(T0 + DAY_MS);
        start(ledger, fakeVersions().store, fake, sink);
        await sink.reached(1);
        expect(sink.reports).toHaveLength(1);
        expect(at(sink.reports, 0).purged).toEqual([]);

        for (let round = 1; round <= 3; round += 1) {
          setNow(T0 + DAY_MS + round * MINUTE_MS);

          const returned: unknown = at(fake.registered, 0).handler();
          expect(returned).toBeUndefined();
          await sink.reached(1 + round);

          expect(sink.reports).toHaveLength(1 + round);
          expect(at(sink.reports, round).at).toBe(new Date(T0 + DAY_MS + round * MINUTE_MS).toISOString());
          expect(at(sink.reports, round).purged).toEqual([]);
        }
        expect(await trash.list()).toEqual([item]);

        // Once the retention period has passed, the next round removes the item.
        setNow(T0 + 30 * DAY_MS);
        at(fake.registered, 0).handler();
        await sink.reached(5);

        expect(sink.reports).toHaveLength(5);
        expect(at(sink.reports, 4).purged.map((entry) => entry.id)).toEqual([item.id]);
        expect(await trash.list()).toEqual([]);
        expect(fake.registered).toHaveLength(1);
      });

      it('Task-6 前の巡回が終わっていない間に来た回は飛ばす', async () => {
        const { ledger, fileKeys, trash } = await makeFixture();
        const key = fileKeys.assign('docs/a.txt');
        const item = await deleteAt(trash, 'docs/a.txt', T0);
        let entered!: () => void;
        const enteredDeleteAll = new Promise<void>((resolve) => {
          entered = resolve;
        });
        let release!: (count: number) => void;
        const gate = new Promise<number>((resolve) => {
          release = resolve;
        });
        const versions = fakeVersions(() => {
          entered();
          return gate;
        });
        const fake = fakeTimers();
        const sink = reportSink();
        setNow(T0 + DAY_MS);
        start(ledger, versions.store, fake, sink);
        await sink.reached(1);
        expect(versions.deleteAllCalls).toEqual([]);
        setNow(T0 + 30 * DAY_MS);

        // This round stays inside deleteAll until the gate opens.
        at(fake.registered, 0).handler();
        await enteredDeleteAll;
        // These two arrive while the round above is still running.
        at(fake.registered, 0).handler();
        at(fake.registered, 0).handler();
        await settle();
        expect(sink.reports).toHaveLength(1);

        release(2);
        await sink.reached(2);
        expect(at(sink.reports, 1).purged).toEqual([{ id: item.id, originalPath: 'docs/a.txt', versions: 2 }]);

        // After the round has finished, the next one runs again.
        at(fake.registered, 0).handler();
        await sink.reached(3);

        expect(sink.reports).toHaveLength(3);
        expect(at(sink.reports, 2).purged).toEqual([]);
        expect(at(sink.reports, 2).failed).toEqual([]);
        expect(versions.deleteAllCalls).toEqual([key]);
      });
    });

    describe('[30] 止める', () => {
      it('Task-6 stop() は、登録のときの handle で timers.clearInterval を呼ぶ', async () => {
        const { ledger } = await makeFixture();
        const fake = fakeTimers();
        const sink = reportSink();
        const running = start(ledger, fakeVersions().store, fake, sink);
        await sink.reached(1);
        expect(fake.cleared).toEqual([]);

        running.stop();

        expect(fake.cleared).toHaveLength(1);
        expect(at(fake.cleared, 0)).toBe(fake.handle);
      });
    });

    describe('[31] 無期限', () => {
      it('F-001/AC-9 保持期間が無期限のとき、巡回は 1 回も走らず(onReport も deleteAll も呼ばれない)、stop() は例外を投げない', async () => {
        const { ledger, fileKeys, trash } = await makeFixture();
        fileKeys.assign('docs/a.txt');
        const item = await deleteAt(trash, 'docs/a.txt', T0);
        const versions = fakeVersions(() => Promise.resolve(1));
        const fake = fakeTimers();
        const sink = reportSink();
        setNow(Date.parse('2126-01-01T00:00:00.000Z'));

        const running = start(ledger, versions.store, fake, sink, { retention: UNLIMITED });
        await settle(20);
        // Whether a timer is registered is not promised; if one is, its rounds must not sweep either.
        for (const registration of fake.registered) {
          registration.handler();
          registration.handler();
        }
        await settle(20);

        expect(sink.reports).toEqual([]);
        expect(versions.deleteAllCalls).toEqual([]);
        expect(await trash.list()).toEqual([item]);
        expect(hashesUnder(trashDir)).toEqual([sha256(A_CONTENT)]);
        expect(() => running.stop()).not.toThrow();
      });
    });

    describe('[32] 巡回の中の例外', () => {
      it('Task-6 台帳を閉じた後でも、handler は例外を外へ出さない(続けて呼んでも同じ)', async () => {
        const { ledger, trash } = await makeFixture();
        await deleteAt(trash, 'docs/a.txt', T0);
        const fake = fakeTimers();
        const sink = reportSink();
        setNow(T0 + DAY_MS);
        start(ledger, fakeVersions().store, fake, sink);
        await sink.reached(1);
        ledger.close();
        setNow(T0 + 30 * DAY_MS);

        // A rejection that nobody handles would also fail this test (Vitest reports unhandled rejections).
        for (let round = 0; round < 3; round += 1) {
          expect(() => at(fake.registered, 0).handler()).not.toThrow();
          await settle(5);
        }

        expect(hashesUnder(trashDir)).toEqual([sha256(A_CONTENT)]);
      });

      it('Task-6 巡回の中で例外が起きた後も、次の回は走れる(例外の後の handler で報告が届く)', async () => {
        const { ledger, trash } = await makeFixture();
        const item = await deleteAt(trash, 'docs/a.txt', T0);
        const fake = fakeTimers();
        const sink = reportSink();
        let broken = false;
        const flakyClock = (): Date => {
          if (broken) throw new Error('the clock is broken (zzq)');
          return clock();
        };
        setNow(T0 + DAY_MS);
        start(ledger, fakeVersions().store, fake, sink, { clock: flakyClock });
        await sink.reached(1);

        broken = true;
        expect(() => at(fake.registered, 0).handler()).not.toThrow();
        await settle(5);
        expect(sink.reports).toHaveLength(1);

        broken = false;
        setNow(T0 + 30 * DAY_MS);
        // The failed round may still be winding up, and a round that arrives meanwhile is skipped; so call again until a report arrives.
        for (let attempt = 0; attempt < 200 && sink.reports.length < 2; attempt += 1) {
          expect(() => at(fake.registered, 0).handler()).not.toThrow();
          await settle(5);
        }

        expect(sink.reports.length).toBeGreaterThanOrEqual(2);
        expect(at(sink.reports, 1).purged.map((entry) => entry.id)).toEqual([item.id]);
        expect(await trash.list()).toEqual([]);
      });
    });
  });
});
