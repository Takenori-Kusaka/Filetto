/** 検索の結果を、原本のファイルと結び、未処理の件数と付記を付ける(F-002 基準17・23・24・27) */
import type { DerivedStore, Position } from '../derived/index.js';
import type { HybridSearch } from '../index/index.js';
import type { Catalog } from './catalog.js';

/** unreadable: 読み取れなかった / glyph-remaining: 日本語に無い字形が残っている */
export type HitNote = 'unreadable' | 'glyph-remaining';

export interface DocumentHit {
  readonly contentHash: string;
  /** この内容を持つファイル(path の昇順)。1 件以上 */
  readonly paths: readonly string[];
  readonly ordinal: number;
  readonly score: number;
  readonly text: string;
  readonly positions: readonly Position[];
  readonly notes: readonly HitNote[];
}

export interface DocumentSearchOptions {
  readonly limit?: number;
  readonly onTextOnly?: () => void;
  readonly visible?: (path: string) => boolean;
}

export interface DocumentSearch {
  /** visible を渡すと、そのパスのファイルだけが在るものとして検索する */
  search(query: string, options?: DocumentSearchOptions): Promise<{ readonly pending: number; readonly hits: readonly DocumentHit[] }>;
}

export function openDocumentSearch(options: {
  readonly catalog: Pick<Catalog, 'files' | 'filesOf' | 'isPending' | 'pendingCount'>;
  readonly derived: Pick<DerivedStore, 'get'>;
  readonly search: HybridSearch;
}): DocumentSearch {
  const { catalog, derived, search } = options;

  const notesOf = (contentHash: string): HitNote[] => {
    const record = derived.get(contentHash);
    const glyph = record?.notes['glyph'] as { readonly remaining?: readonly unknown[] } | undefined;
    return [...(record?.status === 'unreadable' ? (['unreadable'] as const) : []), ...((glyph?.remaining?.length ?? 0) > 0 ? (['glyph-remaining'] as const) : [])];
  };

  return Object.freeze({
    async search(query: string, { visible = () => true, ...searchOptions }: DocumentSearchOptions = {}): Promise<{ readonly pending: number; readonly hits: readonly DocumentHit[] }> {
      // 処理の済んだ、いま在るファイルの内容だけを対象にする(消えたもの・ゴミ箱のものは一覧に無い)
      const only = new Set(
        catalog
          .files()
          .filter((file) => visible(file.path) && !catalog.isPending(file.path))
          .map((file) => file.contentHash),
      );
      const found = await search.search(query, { ...searchOptions, only });
      const notes = new Map<string, readonly HitNote[]>();
      const hits = found.flatMap((hit) => {
        const paths = catalog
          .filesOf(hit.contentHash)
          .map((file) => file.path)
          .filter(visible);
        // 検索の間に消えたもの
        if (paths.length === 0) return [];
        if (!notes.has(hit.contentHash)) notes.set(hit.contentHash, notesOf(hit.contentHash));
        return [{ contentHash: hit.contentHash, paths, ordinal: hit.ordinal, score: hit.score, text: hit.text, positions: hit.positions, notes: notes.get(hit.contentHash) ?? [] }];
      });
      return { pending: catalog.pendingCount(), hits };
    },
  });
}
