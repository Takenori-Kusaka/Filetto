import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openVersionReadLog } from '../../src/version/index.js';

const T0 = Date.parse('2026-01-02T03:04:05.678Z');
const MINUTE = 60 * 1000;

/** Names of the members that are functions: own properties and the prototype chain below Object.prototype. */
function functionMembers(target: object): string[] {
  const names = new Set<string>();
  let current: object | null = target;
  while (current !== null && current !== Object.prototype) {
    for (const key of Reflect.ownKeys(current)) {
      if (key === 'constructor') continue;
      if (typeof (target as Record<string | symbol, unknown>)[key] === 'function') {
        names.add(String(key));
      }
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  return [...names].sort();
}

describe('取得に失敗したバージョンの記録(openVersionReadLog)', () => {
  let tempRoot: string;
  let ledgerPath: string;
  let ledgers: Ledger[];
  let nowMs: number;

  const clock = (): Date => new Date(nowMs);

  function newLedger(): Ledger {
    const ledger = openLedger({ path: ledgerPath });
    ledgers.push(ledger);
    return ledger;
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-read-log-')));
    ledgerPath = path.join(tempRoot, 'ledger', 'ledger.db');
    fs.mkdirSync(path.dirname(ledgerPath));
    ledgers = [];
    nowMs = T0;
  });

  afterEach(() => {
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

  describe('[1] 記録と一覧', () => {
    it('Task-9 記録が無いとき、list() は空の配列', () => {
      const log = openVersionReadLog({ ledger: newLedger(), clock });

      expect(log.list()).toEqual([]);
    });

    it('Task-9 record は VersionReadFailure を返す(at は clock の値の ISO 文字列。ほかは渡した値)', () => {
      const log = openVersionReadLog({ ledger: newLedger(), clock });

      const failure = log.record({ fileKey: 'fk-a', versionId: 'v1', reason: 'hash-mismatch' });

      expect(failure).toEqual({
        at: new Date(T0).toISOString(),
        fileKey: 'fk-a',
        versionId: 'v1',
        reason: 'hash-mismatch',
      });
    });

    it('Task-9 reason が unreadable の記録も、渡した値のまま返る', () => {
      const log = openVersionReadLog({ ledger: newLedger(), clock });
      nowMs = T0 + 5 * MINUTE;

      const failure = log.record({ fileKey: 'fk-b', versionId: 'v7', reason: 'unreadable' });

      expect(failure).toEqual({
        at: new Date(T0 + 5 * MINUTE).toISOString(),
        fileKey: 'fk-b',
        versionId: 'v7',
        reason: 'unreadable',
      });
    });

    it('Task-9 list() は記録を古い順に返す', () => {
      const log = openVersionReadLog({ ledger: newLedger(), clock });

      const first = log.record({ fileKey: 'fk-b', versionId: 'v2', reason: 'unreadable' });
      nowMs = T0 + MINUTE;
      const second = log.record({ fileKey: 'fk-a', versionId: 'v1', reason: 'hash-mismatch' });
      nowMs = T0 + 2 * MINUTE;
      const third = log.record({ fileKey: 'fk-c', versionId: 'v9', reason: 'hash-mismatch' });

      expect(log.list()).toEqual([first, second, third]);
      expect(log.list().map((failure) => failure.at)).toEqual([
        new Date(T0).toISOString(),
        new Date(T0 + MINUTE).toISOString(),
        new Date(T0 + 2 * MINUTE).toISOString(),
      ]);
    });

  });

  describe('[2] 台帳に残る', () => {
    it('Task-9 台帳を閉じて開き直し、openVersionReadLog をやり直しても、同じ記録が返る', () => {
      const firstLedger = newLedger();
      const first = openVersionReadLog({ ledger: firstLedger, clock });
      const a = first.record({ fileKey: 'fk-a', versionId: 'v1', reason: 'hash-mismatch' });
      nowMs = T0 + MINUTE;
      const b = first.record({ fileKey: 'fk-b', versionId: 'v2', reason: 'unreadable' });
      firstLedger.close();

      nowMs = T0 + 10 * MINUTE;
      const second = openVersionReadLog({ ledger: newLedger(), clock });

      expect(second.list()).toEqual([a, b]);
    });

    it('Task-9 開き直した後に足した記録は、前の記録の後ろに並ぶ', () => {
      const firstLedger = newLedger();
      const a = openVersionReadLog({ ledger: firstLedger, clock }).record({
        fileKey: 'fk-a',
        versionId: 'v1',
        reason: 'hash-mismatch',
      });
      firstLedger.close();

      nowMs = T0 + MINUTE;
      const second = openVersionReadLog({ ledger: newLedger(), clock });
      const b = second.record({ fileKey: 'fk-b', versionId: 'v2', reason: 'unreadable' });

      expect(second.list()).toEqual([a, b]);
    });
  });

  describe('[3] 回ごとに残す', () => {
    it('Task-9 同じバージョンを 2 回記録すると、2 件になる', () => {
      const log = openVersionReadLog({ ledger: newLedger(), clock });

      const first = log.record({ fileKey: 'fk-a', versionId: 'v1', reason: 'hash-mismatch' });
      nowMs = T0 + MINUTE;
      const second = log.record({ fileKey: 'fk-a', versionId: 'v1', reason: 'hash-mismatch' });

      expect(log.list()).toHaveLength(2);
      expect(log.list()).toEqual([first, second]);
    });

    it('Task-9 同じバージョンを同じ時刻に 2 回記録しても、2 件になる', () => {
      const log = openVersionReadLog({ ledger: newLedger(), clock });

      log.record({ fileKey: 'fk-a', versionId: 'v1', reason: 'hash-mismatch' });
      log.record({ fileKey: 'fk-a', versionId: 'v1', reason: 'hash-mismatch' });

      expect(log.list()).toHaveLength(2);
    });
  });

  describe('[4] 記録を消す・書き換える操作を公開しない', () => {
    it('Task-9 VersionReadLog のオブジェクトの、関数であるメンバーは record と list だけ', () => {
      const log = openVersionReadLog({ ledger: newLedger(), clock });
      log.record({ fileKey: 'fk-a', versionId: 'v1', reason: 'hash-mismatch' });

      expect(functionMembers(log)).toEqual(['list', 'record']);
    });
  });
});
