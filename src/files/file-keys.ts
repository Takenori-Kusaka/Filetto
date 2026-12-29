import { randomUUID } from 'node:crypto';
import type { Ledger } from '../ledger/index.js';

/**
 * ファイルごとの変わらない識別子(fileKey)と、いまのパスの対応を台帳に持つ。
 *
 * バージョンの保管(VersionStore)は fileKey でファイルを見分ける。パスそのものを識別子にしないのは、
 * リネーム・移動でバージョンが迷子になるのと、消したファイルと後から同じパスに置いたファイルを同じものと扱わないため。
 */
export interface FileKeys {
  /** そのパスの fileKey。まだ無ければ undefined */
  find(path: string): string | undefined;
  /** その fileKey のファイルの、いまのパス。無ければ undefined(ゴミ箱に在るものも) */
  pathOf(fileKey: string): string | undefined;
  /** そのパスの fileKey。まだ無ければ割り当てて返す */
  assign(path: string): string;
  /** 対応を外す(パスが空く)。外した fileKey を返す。無ければ undefined */
  release(path: string): string | undefined;
  /** 既に在る fileKey を、パスへ結び直す(復元・移動のとき)。そのパスに別の対応が在れば例外 */
  bind(path: string, fileKey: string): void;
}

const SCHEMA: readonly string[] = ['CREATE TABLE file_keys(path TEXT PRIMARY KEY, file_key TEXT NOT NULL UNIQUE)'];

/** 表記のゆれ(区切りの \\、先頭の ./、重なった区切り)をそろえる */
function normalize(target: string): string {
  return target
    .split(/[\\/]+/)
    .filter((part) => part !== '' && part !== '.')
    .join('/');
}

export function openFileKeys(ledger: Ledger): FileKeys {
  ledger.migrate('files', SCHEMA);
  const find = (target: string): string | undefined =>
    ledger.get<{ file_key: string }>('SELECT file_key FROM file_keys WHERE path = ?', normalize(target))?.file_key;

  return Object.freeze({
    find,
    pathOf: (fileKey: string): string | undefined => ledger.get<{ path: string }>('SELECT path FROM file_keys WHERE file_key = ?', fileKey)?.path,
    assign(target: string): string {
      const existing = find(target);
      if (existing !== undefined) return existing;
      // VersionStore が受け付ける形([A-Za-z0-9_-])
      const fileKey = randomUUID();
      ledger.run('INSERT INTO file_keys(path, file_key) VALUES(?, ?)', normalize(target), fileKey);
      return fileKey;
    },
    release(target: string): string | undefined {
      const existing = find(target);
      if (existing === undefined) return undefined;
      ledger.run('DELETE FROM file_keys WHERE path = ?', normalize(target));
      return existing;
    },
    bind(target: string, fileKey: string): void {
      const existing = find(target);
      if (existing === fileKey) return;
      if (existing !== undefined) throw new Error('そのパスには、別のファイルの対応が在ります');
      ledger.run('INSERT INTO file_keys(path, file_key) VALUES(?, ?)', normalize(target), fileKey);
    },
  });
}
