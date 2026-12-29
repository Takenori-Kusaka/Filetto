/** 検索の入口(F-003)。REST と MCP が、同じ関数から同じ内容を返す */
import type { FileKeys } from '../files/index.js';
import type { Ingestion, UnprocessedFile } from '../ingest/index.js';

/** 内容を持つファイル。id は安定 ID で、名前・場所・内容が変わっても同じ */
export interface DocumentFile {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface DocumentCandidate {
  /** 抜粋(一致したチャンクの本文) */
  readonly text: string;
  readonly score: number;
  /** 内容の版。ファイルの識別子ではない(同じ内容のファイルは同じ値になり、内容が変わると変わる) */
  readonly revision: string;
  /** path の昇順。1 件以上 */
  readonly files: readonly DocumentFile[];
}

export interface SearchResult {
  /** text-only: 埋め込みを使えず、全文検索だけで返した */
  readonly mode: 'hybrid' | 'text-only';
  readonly pending: number;
  readonly failed: number;
  /** 未処理と失敗のファイル(path の昇順)。設定した件数まで */
  readonly unprocessed: readonly UnprocessedFile[];
  readonly hits: readonly DocumentCandidate[];
}

export interface Documents {
  /** 点の高い順。limit の省略は 10 */
  search(query: string, options?: { readonly limit?: number }): Promise<SearchResult>;
}

const DEFAULT_LIMIT = 10;

export function openDocuments(options: { readonly ingestion: Pick<Ingestion, 'search' | 'unprocessed'>; readonly fileKeys: FileKeys; readonly unprocessedLimit: number }): Documents {
  const { ingestion, fileKeys } = options;
  const fileOf = (path: string): DocumentFile => ({ id: fileKeys.assign(path), name: path.split('/').at(-1) ?? path, path });

  return Object.freeze({
    async search(query: string, { limit = DEFAULT_LIMIT }: { readonly limit?: number } = {}): Promise<SearchResult> {
      let mode: SearchResult['mode'] = 'hybrid';
      const { hits } = await ingestion.search.search(query, { limit, onTextOnly: () => (mode = 'text-only') });
      const unprocessed = ingestion.unprocessed();
      const pending = unprocessed.filter((file) => file.reason === 'pending').length;
      return {
        mode,
        pending,
        failed: unprocessed.length - pending,
        unprocessed: unprocessed.slice(0, options.unprocessedLimit),
        hits: hits.map((hit) => ({ text: hit.text, score: hit.score, revision: hit.contentHash, files: hit.paths.map(fileOf) })),
      };
    },
  });
}
