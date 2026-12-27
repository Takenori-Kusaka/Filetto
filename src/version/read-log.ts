import type { Ledger } from '../ledger/index.js';

/**
 * 取得に失敗したバージョンの記録(F-001 基準 25)。取り出した内容のハッシュが保存時のものと一致しない、
 * または取り出せなかったバージョンの識別子と時刻を、台帳へ足すだけで持つ。記録を消す・書き換える操作は置かない。
 */
export interface VersionReadFailure {
  readonly at: string;
  readonly fileKey: string;
  readonly versionId: string;
  readonly reason: 'hash-mismatch' | 'unreadable';
}

export interface VersionReadLog {
  record(failure: { fileKey: string; versionId: string; reason: 'hash-mismatch' | 'unreadable' }): VersionReadFailure;
  /** 記録。古い順 */
  list(): readonly VersionReadFailure[];
}

interface FailureRow {
  at: string;
  file_key: string;
  version_id: string;
  reason: 'hash-mismatch' | 'unreadable';
}

const SCHEMA: readonly string[] = [
  `CREATE TABLE version_read_failures(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, file_key TEXT NOT NULL, version_id TEXT NOT NULL, reason TEXT NOT NULL)`,
];

export function openVersionReadLog(options: { ledger: Ledger; clock?: () => Date }): VersionReadLog {
  const { ledger } = options;
  const clock = options.clock ?? (() => new Date());
  ledger.migrate('version-read-log', SCHEMA);

  return Object.freeze({
    record(failure: { fileKey: string; versionId: string; reason: 'hash-mismatch' | 'unreadable' }): VersionReadFailure {
      const entry: VersionReadFailure = {
        at: clock().toISOString(),
        fileKey: failure.fileKey,
        versionId: failure.versionId,
        reason: failure.reason,
      };
      ledger.run(
        'INSERT INTO version_read_failures(at, file_key, version_id, reason) VALUES(?, ?, ?, ?)',
        entry.at,
        entry.fileKey,
        entry.versionId,
        entry.reason,
      );
      return entry;
    },

    list(): readonly VersionReadFailure[] {
      return ledger
        .all<FailureRow>('SELECT at, file_key, version_id, reason FROM version_read_failures ORDER BY seq')
        .map((row) => ({ at: row.at, fileKey: row.file_key, versionId: row.version_id, reason: row.reason }));
    },
  });
}
