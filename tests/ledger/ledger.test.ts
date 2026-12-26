import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LedgerError, openLedger } from '../../src/ledger/index.js';
import type { Ledger, LedgerErrorCode } from '../../src/ledger/index.js';

interface CountRow {
  n: number;
}

interface ItemRow {
  id: number;
  name: string | null;
}

/** The call must throw a LedgerError carrying the given code. Returns the error. */
function expectLedgerError(call: () => unknown, code: LedgerErrorCode): LedgerError {
  let caught: unknown;
  let returned = false;
  try {
    call();
    returned = true;
  } catch (error) {
    caught = error;
  }
  expect(returned, 'the call must fail, but it succeeded').toBe(false);
  expect(caught).toBeInstanceOf(LedgerError);
  expect(caught).toBeInstanceOf(Error);
  expect((caught as LedgerError).code).toBe(code);
  return caught as LedgerError;
}

/** The single value of a one-column row (PRAGMA results), whatever the column is called. */
function singleValue(row: object | undefined): unknown {
  expect(row).toBeDefined();
  const values = Object.values(row as object);
  expect(values).toHaveLength(1);
  return values[0];
}

function tableExists(ledger: Ledger, name: string): boolean {
  const row = ledger.get<CountRow>(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?",
    name,
  );
  return Number(row?.n) === 1;
}

function count(ledger: Ledger, table: string): number {
  const row = ledger.get<CountRow>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(row?.n);
}

describe('Ledger', () => {
  let tempRoot: string;
  let dbPath: string;
  let opened: Ledger[];

  function open(target: string = dbPath): Ledger {
    const ledger = openLedger({ path: target });
    opened.push(ledger);
    return ledger;
  }

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-ledger-'));
    dbPath = path.join(tempRoot, 'filetto.db');
    opened = [];
  });

  afterEach(() => {
    for (const ledger of opened) {
      try {
        ledger.close();
      } catch {
        // cleanup only
      }
    }
    opened = [];
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('開く', () => {
    it('[1] ファイルが無ければ作る', () => {
      expect(fs.existsSync(dbPath)).toBe(false);
      open();
      expect(fs.existsSync(dbPath)).toBe(true);
      expect(fs.statSync(dbPath).isFile()).toBe(true);
    });

    it('[1] 親ディレクトリが無いパスは LedgerError(unavailable)', () => {
      const target = path.join(tempRoot, 'no-such-dir', 'filetto.db');
      expectLedgerError(() => open(target), 'unavailable');
    });

    it('[1] ディレクトリを指すパスは LedgerError(unavailable)', () => {
      const target = path.join(tempRoot, 'a-directory');
      fs.mkdirSync(target);
      expectLedgerError(() => open(target), 'unavailable');
    });

    it('[2] journal_mode は wal', () => {
      const ledger = open();
      const mode = singleValue(ledger.get('PRAGMA journal_mode'));
      expect(String(mode).toLowerCase()).toBe('wal');
    });

    it('[2] busy_timeout は 5000 ms', () => {
      const ledger = open();
      const timeout = singleValue(ledger.get('PRAGMA busy_timeout'));
      expect(Number(timeout)).toBe(5000);
    });

    it('[2] 開き直しても wal と busy_timeout 5000 ms のまま', () => {
      open().close();
      const ledger = open();
      expect(String(singleValue(ledger.get('PRAGMA journal_mode'))).toLowerCase()).toBe('wal');
      expect(Number(singleValue(ledger.get('PRAGMA busy_timeout')))).toBe(5000);
    });
  });

  describe('migrate', () => {
    const S1 = 'CREATE TABLE t1 (id INTEGER PRIMARY KEY, name TEXT)';
    const S2 = "INSERT INTO t1 (id, name) VALUES (1, 'seed')";
    const S3 = 'CREATE TABLE t3 (id INTEGER PRIMARY KEY)';

    it('[3] 段を順に当てる', () => {
      const ledger = open();
      ledger.migrate('a', [S1, S2]);
      expect(ledger.all<ItemRow>('SELECT id, name FROM t1')).toEqual([{ id: 1, name: 'seed' }]);
    });

    it('[3] 同じ段でもう一度呼んでも、適用済みの段は再実行されない', () => {
      const ledger = open();
      ledger.migrate('a', [S1, S2]);
      // S1 has no IF NOT EXISTS and S2 inserts a fixed primary key: re-running either would fail.
      ledger.migrate('a', [S1, S2]);
      expect(count(ledger, 't1')).toBe(1);
    });

    it('[3] 段を足して呼ぶと、足した段だけが当たる', () => {
      const ledger = open();
      ledger.migrate('a', [S1, S2]);
      expect(tableExists(ledger, 't3')).toBe(false);
      ledger.migrate('a', [S1, S2, S3]);
      expect(tableExists(ledger, 't3')).toBe(true);
      expect(count(ledger, 't1')).toBe(1);
    });

    it('[3] component が違えば段の数え方は独立', () => {
      const ledger = open();
      ledger.migrate('a', [S1, S2]);
      // 'b' has applied nothing yet, so its first step must run even though 'a' is at step 2.
      ledger.migrate('b', ['CREATE TABLE b1 (id INTEGER PRIMARY KEY)']);
      expect(tableExists(ledger, 'b1')).toBe(true);
      ledger.migrate('b', [
        'CREATE TABLE b1 (id INTEGER PRIMARY KEY)',
        'CREATE TABLE b2 (id INTEGER PRIMARY KEY)',
      ]);
      expect(tableExists(ledger, 'b2')).toBe(true);
      // 'a' is unaffected by the steps of 'b'.
      ledger.migrate('a', [S1, S2, S3]);
      expect(tableExists(ledger, 't3')).toBe(true);
      expect(count(ledger, 't1')).toBe(1);
    });

    it('[3] 閉じて開き直しても、適用済みの段を覚えている', () => {
      const first = open();
      first.migrate('a', [S1, S2]);
      first.close();

      const second = open();
      second.migrate('a', [S1, S2]);
      expect(count(second, 't1')).toBe(1);
      second.migrate('a', [S1, S2, S3]);
      expect(tableExists(second, 't3')).toBe(true);
      expect(count(second, 't1')).toBe(1);
    });

    it('[4] 途中の段が失敗したら、その呼び出しで当てた段は全部戻り LedgerError(failed)', () => {
      const ledger = open();
      ledger.migrate('a', [S1]);

      expectLedgerError(
        () => ledger.migrate('a', [S1, S2, S3, 'THIS IS NOT VALID SQL']),
        'failed',
      );

      // S2 (a row) and S3 (a table) were applied by the failed call: both must be gone.
      expect(count(ledger, 't1')).toBe(0);
      expect(tableExists(ledger, 't3')).toBe(false);
      // The step applied by the earlier successful call stays.
      expect(tableExists(ledger, 't1')).toBe(true);
    });

    it('[4] 失敗の後、正しい段で呼べば当たる', () => {
      const ledger = open();
      ledger.migrate('a', [S1]);
      expectLedgerError(
        () => ledger.migrate('a', [S1, S2, S3, 'THIS IS NOT VALID SQL']),
        'failed',
      );

      const S4 = 'CREATE TABLE t4 (id INTEGER PRIMARY KEY)';
      ledger.migrate('a', [S1, S2, S3, S4]);
      expect(count(ledger, 't1')).toBe(1);
      expect(tableExists(ledger, 't3')).toBe(true);
      expect(tableExists(ledger, 't4')).toBe(true);
    });

    it('[4] 最初の呼び出しの最初の段が失敗しても、次に正しい段で呼べば当たる', () => {
      const ledger = open();
      expectLedgerError(() => ledger.migrate('a', ['THIS IS NOT VALID SQL']), 'failed');
      ledger.migrate('a', [S1, S2]);
      expect(count(ledger, 't1')).toBe(1);
    });
  });

  describe('transaction', () => {
    function prepare(ledger: Ledger): void {
      ledger.migrate('test', [
        'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)',
        'CREATE TABLE logs (id INTEGER PRIMARY KEY, name TEXT)',
      ]);
    }

    it('[5] fn の戻り値を返す', () => {
      const ledger = open();
      prepare(ledger);
      const result = ledger.transaction(() => {
        ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'a');
        return 'done';
      });
      expect(result).toBe('done');
    });

    it('[5] fn が例外を投げたら、複数の表にまたがる更新も全部戻り、同じ例外が投げ直される', () => {
      const ledger = open();
      prepare(ledger);
      ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'before');

      const failure = new Error('fn failed');
      let caught: unknown;
      try {
        ledger.transaction(() => {
          ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 2, 'inside');
          ledger.run('UPDATE items SET name = ? WHERE id = ?', 'changed', 1);
          ledger.run('INSERT INTO logs (id, name) VALUES (?, ?)', 1, 'inside');
          throw failure;
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBe(failure);
      expect(ledger.all<ItemRow>('SELECT id, name FROM items ORDER BY id')).toEqual([
        { id: 1, name: 'before' },
      ]);
      expect(count(ledger, 'logs')).toBe(0);
    });

    it('[5] 例外で戻った後も、次の transaction と run は使える', () => {
      const ledger = open();
      prepare(ledger);
      expect(() =>
        ledger.transaction(() => {
          ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'a');
          throw new Error('fn failed');
        }),
      ).toThrow('fn failed');

      ledger.transaction(() => {
        ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'b');
      });
      ledger.run('INSERT INTO logs (id, name) VALUES (?, ?)', 1, 'c');
      expect(ledger.all<ItemRow>('SELECT id, name FROM items')).toEqual([{ id: 1, name: 'b' }]);
      expect(count(ledger, 'logs')).toBe(1);
    });

    it('[5] fn が正常に終われば確定し、閉じて開き直しても残る', () => {
      const first = open();
      prepare(first);
      first.transaction(() => {
        first.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'a');
        first.run('INSERT INTO logs (id, name) VALUES (?, ?)', 1, 'b');
      });
      first.close();

      const second = open();
      expect(second.all<ItemRow>('SELECT id, name FROM items')).toEqual([{ id: 1, name: 'a' }]);
      expect(second.all<ItemRow>('SELECT id, name FROM logs')).toEqual([{ id: 1, name: 'b' }]);
    });

    it('[6] 入れ子は LedgerError(failed) で、外側の更新も戻る', () => {
      const ledger = open();
      prepare(ledger);

      expectLedgerError(
        () =>
          ledger.transaction(() => {
            ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'outer');
            ledger.transaction(() => {
              ledger.run('INSERT INTO logs (id, name) VALUES (?, ?)', 1, 'inner');
            });
          }),
        'failed',
      );

      expect(count(ledger, 'items')).toBe(0);
      expect(count(ledger, 'logs')).toBe(0);
    });

    it('[6] 入れ子で失敗した後も、次の transaction は使える', () => {
      const ledger = open();
      prepare(ledger);
      expectLedgerError(
        () =>
          ledger.transaction(() => {
            ledger.transaction(() => undefined);
          }),
        'failed',
      );

      ledger.transaction(() => {
        ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'a');
      });
      expect(count(ledger, 'items')).toBe(1);
    });
  });

  describe('run・all・get', () => {
    function prepare(ledger: Ledger): void {
      ledger.migrate('test', [
        'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)',
        'CREATE TABLE vals (id INTEGER PRIMARY KEY, v)',
      ]);
    }

    it('[7] run は変更した行数を changes で返す', () => {
      const ledger = open();
      prepare(ledger);
      expect(ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'a').changes).toBe(1);
      expect(ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 2, 'a').changes).toBe(1);
      expect(ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 3, 'b').changes).toBe(1);
      expect(ledger.run('UPDATE items SET name = ? WHERE name = ?', 'z', 'a').changes).toBe(2);
      expect(ledger.run('UPDATE items SET name = ? WHERE name = ?', 'z', 'none').changes).toBe(0);
      expect(ledger.run('DELETE FROM items').changes).toBe(3);
    });

    it('[7] パラメータは ? の位置指定', () => {
      const ledger = open();
      prepare(ledger);
      ledger.run('INSERT INTO items (name, id) VALUES (?, ?)', 'first', 10);
      ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 20, 'second');
      expect(ledger.all<ItemRow>('SELECT id, name FROM items ORDER BY id')).toEqual([
        { id: 10, name: 'first' },
        { id: 20, name: 'second' },
      ]);
      expect(
        ledger.get<ItemRow>('SELECT id, name FROM items WHERE id > ? AND name = ?', 15, 'second'),
      ).toEqual({ id: 20, name: 'second' });
    });

    it('[7] string・number・bigint・null・Uint8Array をパラメータに渡せる', () => {
      const ledger = open();
      prepare(ledger);
      ledger.run('INSERT INTO vals (id, v) VALUES (?, ?)', 1, 'text');
      ledger.run('INSERT INTO vals (id, v) VALUES (?, ?)', 2, 42);
      ledger.run('INSERT INTO vals (id, v) VALUES (?, ?)', 3, 43n);
      ledger.run('INSERT INTO vals (id, v) VALUES (?, ?)', 4, null);
      ledger.run('INSERT INTO vals (id, v) VALUES (?, ?)', 5, new Uint8Array([0, 1, 255]));

      // Checked through SQL so that the test does not depend on how values are mapped back.
      const rows = ledger.all<{ id: number; kind: string; shown: string | null }>(
        'SELECT id, typeof(v) AS kind, CASE typeof(v) WHEN \'blob\' THEN hex(v) ELSE CAST(v AS TEXT) END AS shown FROM vals ORDER BY id',
      );
      expect(rows).toEqual([
        { id: 1, kind: 'text', shown: 'text' },
        { id: 2, kind: 'integer', shown: '42' },
        { id: 3, kind: 'integer', shown: '43' },
        { id: 4, kind: 'null', shown: null },
        { id: 5, kind: 'blob', shown: '0001FF' },
      ]);
    });

    it('[7] all は行をオブジェクトの配列で返し、無ければ空の配列', () => {
      const ledger = open();
      prepare(ledger);
      expect(ledger.all<ItemRow>('SELECT id, name FROM items')).toEqual([]);
      ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 2, 'b');
      ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, null);
      const rows = ledger.all<ItemRow>('SELECT id, name FROM items ORDER BY id');
      expect(Array.isArray(rows)).toBe(true);
      expect(rows).toEqual([
        { id: 1, name: null },
        { id: 2, name: 'b' },
      ]);
    });

    it('[7] get は 1 行をオブジェクトで返し、無ければ undefined', () => {
      const ledger = open();
      prepare(ledger);
      ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'a');
      expect(ledger.get<ItemRow>('SELECT id, name FROM items WHERE id = ?', 1)).toEqual({
        id: 1,
        name: 'a',
      });
      expect(ledger.get<ItemRow>('SELECT id, name FROM items WHERE id = ?', 99)).toBeUndefined();
    });

    it('[7] run の SQL の誤りは LedgerError(failed)', () => {
      const ledger = open();
      prepare(ledger);
      expectLedgerError(() => ledger.run('THIS IS NOT VALID SQL'), 'failed');
      expectLedgerError(
        () => ledger.run('INSERT INTO no_such_table (id) VALUES (?)', 1),
        'failed',
      );
    });

    it('[7] run の制約の違反は LedgerError(failed) で、行は増えない', () => {
      const ledger = open();
      prepare(ledger);
      ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'a');
      expectLedgerError(
        () => ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'dup'),
        'failed',
      );
      expect(ledger.all<ItemRow>('SELECT id, name FROM items')).toEqual([{ id: 1, name: 'a' }]);
    });
  });

  describe('close', () => {
    function prepared(): Ledger {
      const ledger = open();
      ledger.migrate('test', ['CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)']);
      return ledger;
    }

    it('[8] close の後の run は LedgerError(unavailable)', () => {
      const ledger = prepared();
      ledger.close();
      expectLedgerError(
        () => ledger.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'a'),
        'unavailable',
      );
    });

    it('[8] close の後の all は LedgerError(unavailable)', () => {
      const ledger = prepared();
      ledger.close();
      expectLedgerError(() => ledger.all('SELECT id, name FROM items'), 'unavailable');
    });

    it('[8] close の後の get は LedgerError(unavailable)', () => {
      const ledger = prepared();
      ledger.close();
      expectLedgerError(() => ledger.get('SELECT id, name FROM items'), 'unavailable');
    });

    it('[8] close の後の transaction は LedgerError(unavailable)', () => {
      const ledger = prepared();
      ledger.close();
      expectLedgerError(() => ledger.transaction(() => 1), 'unavailable');
    });

    it('[8] close の後の migrate は LedgerError(unavailable)', () => {
      const ledger = prepared();
      ledger.close();
      expectLedgerError(
        () => ledger.migrate('test', ['CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)']),
        'unavailable',
      );
      expectLedgerError(
        () => ledger.migrate('other', ['CREATE TABLE other (id INTEGER PRIMARY KEY)']),
        'unavailable',
      );
    });

    it('[8] close を 2 回呼んでも例外にならない', () => {
      const ledger = prepared();
      ledger.close();
      expect(() => ledger.close()).not.toThrow();
    });
  });

  describe('同じファイルを 2 つで開く', () => {
    it('[9] 同時に開け、片方で確定した行がもう片方の all で読める', () => {
      const a = open();
      a.migrate('test', ['CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)']);
      const b = open();

      a.run('INSERT INTO items (id, name) VALUES (?, ?)', 1, 'from-a');
      expect(b.all<ItemRow>('SELECT id, name FROM items ORDER BY id')).toEqual([
        { id: 1, name: 'from-a' },
      ]);

      b.transaction(() => {
        b.run('INSERT INTO items (id, name) VALUES (?, ?)', 2, 'from-b');
      });
      expect(a.all<ItemRow>('SELECT id, name FROM items ORDER BY id')).toEqual([
        { id: 1, name: 'from-a' },
        { id: 2, name: 'from-b' },
      ]);
    });
  });
});
