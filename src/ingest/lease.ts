/**
 * 取り込みを、同じ派生物の置き場を使うプロセスのうちの 1 つに限る印(F-003 基準 47)。
 * 印は派生物の台帳に置き、持っている間は更新し続ける。更新が途絶えたら、ほかのプロセスが引き継ぐ。
 */
import { randomUUID } from 'node:crypto';
import type { Ledger } from '../ledger/index.js';

export interface Lease {
  /** 印を取る、または更新する。いま自分が持っていれば true */
  renew(): boolean;
  release(): void;
}

const SCHEMA: readonly string[] = ['CREATE TABLE ingestion_lease(id INTEGER PRIMARY KEY CHECK(id = 1), owner TEXT NOT NULL, renewed_at INTEGER NOT NULL)'];

export function openLease(options: { readonly ledger: Ledger; readonly leaseMs: number; readonly now?: () => number }): Lease {
  const { ledger, leaseMs } = options;
  const now = options.now ?? (() => Date.now());
  const owner = randomUUID();
  ledger.migrate('ingestion-lease', SCHEMA);

  return Object.freeze({
    renew(): boolean {
      return ledger.transaction(() => {
        const at = now();
        const held = ledger.get<{ owner: string; renewed_at: number }>('SELECT owner, renewed_at FROM ingestion_lease WHERE id = 1');
        // 時計が戻って、更新の時刻が先の時刻になったものも、途絶えたとみなす
        if (held !== undefined && held.owner !== owner && Math.abs(at - Number(held.renewed_at)) <= leaseMs) return false;
        ledger.run('INSERT INTO ingestion_lease(id, owner, renewed_at) VALUES(1, ?, ?) ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, renewed_at = excluded.renewed_at', owner, at);
        return true;
      });
    },
    release(): void {
      ledger.run('DELETE FROM ingestion_lease WHERE owner = ?', owner);
    },
  });
}
