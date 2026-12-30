import type { Ledger } from '../ledger/index.js';

/**
 * 操作履歴と監査ログ(F-001 基準 13・14 と、非機能の要求の監査ログ)。台帳の 1 つの表に、
 * 実行時刻・操作種別・変更前のパス・変更後のパス・呼び出し経路を、足すだけで持つ。記録を消す・書き換える操作は置かない。
 */

export type OperationKind = 'delete' | 'restore' | 'rename' | 'move' | 'create-folder' | 'upload' | 'copy';
export type OperationVia = 'rest' | 'mcp';

export interface OperationRecord {
  /** 記録の順の番号(1 から増える) */
  readonly seq: number;
  readonly at: string;
  readonly kind: OperationKind;
  /** 変更前のパス(原本ディレクトリからの相対パス。区切りは '/') */
  readonly pathBefore: string;
  /** 変更後のパス。削除は null。復元・フォルダーの作成・アップロードは pathBefore と同じ。コピーは pathBefore が元で、こちらが先 */
  readonly pathAfter: string | null;
  readonly via: OperationVia;
}

export interface History {
  record(entry: { kind: OperationKind; pathBefore: string; pathAfter?: string | null; via: OperationVia }): OperationRecord;
  /** 記録。新しい順。limit の省略は DEFAULT_HISTORY_LIMIT */
  list(options?: { limit?: number }): readonly OperationRecord[];
}

interface OperationRow {
  seq: number;
  at: string;
  kind: OperationKind;
  path_before: string;
  path_after: string | null;
  via: OperationVia;
}

const SCHEMA: readonly string[] = [
  `CREATE TABLE operations(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL,
    path_before TEXT NOT NULL, path_after TEXT, via TEXT NOT NULL)`,
];

/** 件数を指定しないときの、記録の件数 */
export const DEFAULT_HISTORY_LIMIT = 100;

const slashes = (target: string): string => target.replace(/\\/g, '/');

function toRecord(row: OperationRow): OperationRecord {
  return { seq: row.seq, at: row.at, kind: row.kind, pathBefore: row.path_before, pathAfter: row.path_after, via: row.via };
}

export function openHistory(options: { ledger: Ledger; clock?: () => Date }): History {
  const { ledger } = options;
  const clock = options.clock ?? (() => new Date());
  ledger.migrate('history', SCHEMA);

  return Object.freeze({
    record(entry: { kind: OperationKind; pathBefore: string; pathAfter?: string | null; via: OperationVia }): OperationRecord {
      const pathAfter = entry.pathAfter === undefined || entry.pathAfter === null ? null : slashes(entry.pathAfter);
      const row = ledger.get<OperationRow>(
        'INSERT INTO operations(at, kind, path_before, path_after, via) VALUES(?, ?, ?, ?, ?) RETURNING seq, at, kind, path_before, path_after, via',
        clock().toISOString(),
        entry.kind,
        slashes(entry.pathBefore),
        pathAfter,
        entry.via,
      );
      if (row === undefined) throw new Error('操作を記録できません');
      return toRecord(row);
    },

    list(listOptions: { limit?: number } = {}): readonly OperationRecord[] {
      return ledger
        .all<OperationRow>(
          'SELECT seq, at, kind, path_before, path_after, via FROM operations ORDER BY seq DESC LIMIT ?',
          listOptions.limit ?? DEFAULT_HISTORY_LIMIT,
        )
        .map(toRecord);
    },
  });
}
