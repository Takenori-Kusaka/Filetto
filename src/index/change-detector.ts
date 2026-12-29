/** 同じデータベースを、ほかの接続が書き換えたかを見分ける。自分の書き込みでは変わらない(SQLite の data_version) */
import type { Ledger } from '../ledger/index.js';

export function openChangeDetector(ledger: Ledger): { changed(): boolean } {
  let seen: number | undefined;
  return {
    /** 前に呼んだ後に、ほかの接続の書き込みが在れば true。初めての呼び出しも true */
    changed(): boolean {
      const version = Number(ledger.get<{ data_version: number }>('PRAGMA data_version')?.data_version);
      if (version === seen) return false;
      seen = version;
      return true;
    },
  };
}
