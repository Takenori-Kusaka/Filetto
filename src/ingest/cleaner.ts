/** どこからも指されなくなった派生物を消す(F-002 基準35)。消すのは派生物だけで、原本・ゴミ箱・バージョンには触れない */
import type { DerivedStore } from '../derived/index.js';
import type { TextIndex, VectorIndex } from '../index/index.js';
import type { TrashedContents } from '../trash/index.js';
import type { Catalog } from './catalog.js';

export interface Cleaner {
  /** 消した内容の hash(昇順) */
  run(): Promise<readonly string[]>;
}

export function openCleaner(options: {
  readonly catalog: Pick<Catalog, 'files'>;
  readonly derived: Pick<DerivedStore, 'hashes' | 'delete'>;
  readonly textIndex: Pick<TextIndex, 'remove'>;
  readonly vectorIndex?: Pick<VectorIndex, 'remove'>;
  readonly trashed: TrashedContents;
}): Cleaner {
  return Object.freeze({
    async run(): Promise<readonly string[]> {
      // ゴミ箱を調べている間に消されたファイルは、調べた結果にも、後で読む一覧にも無い。前後の両方の一覧を使う
      const before = options.catalog.files();
      const trashed = await options.trashed.hashes();
      // ゴミ箱の内容が分からない間は、まだ要るかもしれないので消さない
      if (trashed === undefined) return [];
      const present = new Set([...before, ...options.catalog.files()].map((file) => file.contentHash));
      const unused = options.derived.hashes().filter((contentHash) => !present.has(contentHash) && !trashed.has(contentHash));
      for (const contentHash of unused) {
        // 派生物の記録を最後に消す。途中で落ちても、次の回でやり直せる
        options.textIndex.remove(contentHash);
        options.vectorIndex?.remove(contentHash);
        options.derived.delete(contentHash);
      }
      return unused;
    },
  });
}
