/**
 * 検索・取得・該当箇所の表示の記録(F-003 基準 40・58)。操作の履歴と同じ台帳の、別の表に足すだけで持つ。
 * 入れるのは時刻・種類・経路・安定 ID だけで、検索語・本文・ファイル名・パスは入れない。
 */
import type { Ledger } from '../ledger/index.js';
import type { OperationVia } from './history.js';

export type DocumentUse = 'search' | 'text' | 'content' | 'view';

export interface DocumentUses {
  /** 安定 ID ごとに 1 行。空なら、対象の無い 1 行(候補の無かった検索) */
  record(kind: DocumentUse, via: OperationVia, fileKeys: readonly string[]): void;
}

const SCHEMA: readonly string[] = [
  `CREATE TABLE document_uses(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, via TEXT NOT NULL, file_key TEXT)`,
];

export function openDocumentUses(options: { readonly ledger: Ledger; readonly clock?: () => Date }): DocumentUses {
  const { ledger } = options;
  const clock = options.clock ?? (() => new Date());
  ledger.migrate('document-uses', SCHEMA);

  return Object.freeze({
    record(kind: DocumentUse, via: OperationVia, fileKeys: readonly string[]): void {
      const at = clock().toISOString();
      const targets: readonly (string | null)[] = fileKeys.length === 0 ? [null] : [...new Set(fileKeys)];
      ledger.transaction(() => {
        for (const fileKey of targets) ledger.run('INSERT INTO document_uses(at, kind, via, file_key) VALUES(?, ?, ?, ?)', at, kind, via, fileKey);
      });
    },
  });
}
