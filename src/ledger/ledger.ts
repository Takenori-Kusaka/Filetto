import { DatabaseSync } from 'node:sqlite';

/**
 * Filetto の台帳(ADR-0006)。Node.js 組み込みの `node:sqlite` の 1 つのデータベースに、
 * 版の一覧・ゴミ箱・操作履歴・監査ログの表を置く。WAL で開き、busy timeout は 5000 ms。
 * 複数の表にまたがる更新は `transaction` で 1 つにまとめる。
 *
 * `node:sqlite` の型とエラーは、このファイルの外へ出さない。
 */

export type LedgerErrorCode = 'unavailable' | 'failed';

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

export type LedgerValue = string | number | bigint | null | Uint8Array;

export interface Ledger {
  /** component ごとに、steps のうち未適用の分だけを順に当てる。1 回の呼び出しは 1 つのトランザクション */
  migrate(component: string, steps: readonly string[]): void;
  run(sql: string, ...params: LedgerValue[]): { changes: number };
  all<T extends object>(sql: string, ...params: LedgerValue[]): T[];
  get<T extends object>(sql: string, ...params: LedgerValue[]): T | undefined;
  /** fn の中の更新を 1 つのトランザクションにする。fn が例外を投げたら全部を戻し、同じ例外を投げ直す。入れ子にはできない */
  transaction<T>(fn: () => T): T;
  close(): void;
}

const BUSY_TIMEOUT_MS = 5000;

/** 整数の number は INTEGER として渡す(node:sqlite は number を REAL として渡すため、型の無い列で 42 が 42.0 になる) */
function bind(params: readonly LedgerValue[]): LedgerValue[] {
  return params.map((value) => (typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : value));
}

function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split('\n')[0] ?? '').slice(0, 200);
}

class SqliteLedger implements Ledger {
  private db: DatabaseSync | null;
  private inTransaction = false;
  /** 入れ子の呼び出しがあったトランザクションは、fn が正常に終わっても確定しない */
  private poisoned = false;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  migrate(component: string, steps: readonly string[]): void {
    this.transaction(() => {
      const row = this.get<{ applied: number }>('SELECT applied FROM ledger_migrations WHERE component = ?', component);
      const applied = row?.applied ?? 0;
      for (const step of steps.slice(applied)) {
        try {
          this.open().exec(step);
        } catch (error) {
          throw new LedgerError('failed', `台帳のスキーマを更新できません(${component}): ${reasonOf(error)}`);
        }
      }
      if (steps.length > applied) {
        this.run(
          'INSERT INTO ledger_migrations(component, applied) VALUES(?, ?) ON CONFLICT(component) DO UPDATE SET applied = excluded.applied',
          component,
          steps.length,
        );
      }
    });
  }

  run(sql: string, ...params: LedgerValue[]): { changes: number } {
    const db = this.open();
    try {
      const statement = db.prepare(sql);
      // 全文検索(FTS5)の表を書くと、最後の rowid が number に収まらず、node:sqlite が書いた後で例外を投げる
      statement.setReadBigInts(true);
      const result = statement.run(...bind(params));
      return { changes: Number(result.changes) };
    } catch (error) {
      throw new LedgerError('failed', `台帳を更新できません: ${reasonOf(error)}`);
    }
  }

  all<T extends object>(sql: string, ...params: LedgerValue[]): T[] {
    const db = this.open();
    try {
      return db.prepare(sql).all(...bind(params)).map((row) => ({ ...row }) as T);
    } catch (error) {
      throw new LedgerError('failed', `台帳を読めません: ${reasonOf(error)}`);
    }
  }

  get<T extends object>(sql: string, ...params: LedgerValue[]): T | undefined {
    const db = this.open();
    try {
      const row = db.prepare(sql).get(...bind(params));
      return row === undefined ? undefined : ({ ...row } as T);
    } catch (error) {
      throw new LedgerError('failed', `台帳を読めません: ${reasonOf(error)}`);
    }
  }

  transaction<T>(fn: () => T): T {
    const db = this.open();
    if (this.inTransaction) {
      this.poisoned = true;
      throw new LedgerError('failed', '台帳のトランザクションは入れ子にできません');
    }
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      throw new LedgerError('failed', `台帳のトランザクションを始められません: ${reasonOf(error)}`);
    }
    this.inTransaction = true;
    this.poisoned = false;
    let result: T;
    try {
      result = fn();
    } catch (error) {
      this.rollback();
      throw error;
    }
    if (this.poisoned) {
      this.rollback();
      throw new LedgerError('failed', '台帳のトランザクションは入れ子にできません');
    }
    try {
      db.exec('COMMIT');
    } catch (error) {
      this.rollback();
      throw new LedgerError('failed', `台帳のトランザクションを確定できません: ${reasonOf(error)}`);
    }
    this.inTransaction = false;
    return result;
  }

  close(): void {
    if (this.db === null) return;
    const db = this.db;
    this.db = null;
    this.inTransaction = false;
    try {
      db.close();
    } catch {
      // 閉じられなかった接続は、プロセスの終了で解放される
    }
  }

  private rollback(): void {
    this.inTransaction = false;
    this.poisoned = false;
    try {
      this.db?.exec('ROLLBACK');
    } catch {
      // 既に戻っている(SQLite が自分で戻した)場合がある
    }
  }

  private open(): DatabaseSync {
    if (this.db === null) throw new LedgerError('unavailable', '台帳は閉じています');
    return this.db;
  }
}

/** 台帳を開く(無ければ作る)。開けなければ LedgerError(code: 'unavailable') */
export function openLedger(options: { path: string }): Ledger {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(options.path);
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE IF NOT EXISTS ledger_migrations(component TEXT PRIMARY KEY, applied INTEGER NOT NULL)');
  } catch (error) {
    try {
      db?.close();
    } catch {
      // 開けていない接続は閉じられない
    }
    throw new LedgerError('unavailable', `台帳を開けません: ${reasonOf(error)}`);
  }
  return new SqliteLedger(db);
}
