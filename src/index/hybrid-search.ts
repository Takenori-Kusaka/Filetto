/** 全文検索と埋め込みの点を統合した検索(F-002 基準20・37) */
import type { Embedder } from '../embed/index.js';
import type { TextHit, TextIndex } from './text-index.js';
import type { VectorHit, VectorIndex } from './vector-index.js';

/** score は統合した点(0〜1) */
export type SearchHit = TextHit;

export interface HybridSearch {
  /** onTextOnly は、その回の結果に埋め込みを使えなかったときに呼ぶ */
  search(query: string, options?: { readonly limit?: number; readonly only?: ReadonlySet<string>; readonly onTextOnly?: () => void }): Promise<readonly SearchHit[]>;
}

const DEFAULT_LIMIT = 20;
/** 全文検索から受け取る候補の数。多くの文書に出る語でも、点の低いチャンクの本文まで読まないようにする */
const TEXT_CANDIDATES = 200;

interface Candidate {
  readonly contentHash: string;
  readonly ordinal: number;
  text: number;
  vector: number;
}

export function openHybridSearch(options: {
  readonly text: TextIndex;
  /** 使えないとき(モデルを取得できなかったなど)は渡さない。全文検索だけで返す */
  readonly vectors?: { readonly index: VectorIndex; readonly embedder: Pick<Embedder, 'embedQuery'> };
  readonly weights: { readonly text: number; readonly vector: number };
  /** 埋め込みの計算に失敗したとき(その回は全文検索だけで返す) */
  readonly onVectorError?: (error: unknown) => void;
}): HybridSearch {
  const { text, vectors, weights } = options;

  const vectorHits = async (query: string, only: ReadonlySet<string> | undefined): Promise<readonly VectorHit[] | undefined> => {
    if (vectors === undefined) return undefined;
    try {
      return vectors.index.search(await vectors.embedder.embedQuery(query), only === undefined ? {} : { only });
    } catch (error) {
      options.onVectorError?.(error);
      return undefined;
    }
  };

  return Object.freeze({
    async search(query: string, searchOptions: { readonly limit?: number; readonly only?: ReadonlySet<string>; readonly onTextOnly?: () => void } = {}): Promise<readonly SearchHit[]> {
      if (query.trim() === '') return [];
      const { limit = DEFAULT_LIMIT, only } = searchOptions;
      const byVector = await vectorHits(query, only);
      if (byVector === undefined) searchOptions.onTextOnly?.();
      const byText = text.search(query, { limit: Math.max(limit, TEXT_CANDIDATES), ...(only === undefined ? {} : { only }) });

      const candidates = new Map<string, Candidate>();
      const candidate = (hit: { readonly contentHash: string; readonly ordinal: number }): Candidate => {
        const key = `${hit.contentHash}:${hit.ordinal}`;
        let found = candidates.get(key);
        if (found === undefined) candidates.set(key, (found = { contentHash: hit.contentHash, ordinal: hit.ordinal, text: 0, vector: 0 }));
        return found;
      };
      // どちらも点の高い順に並んでいる
      const highestText = byText[0]?.score ?? 0;
      for (const hit of byText) candidate(hit).text = hit.score / highestText;
      if (byVector !== undefined && byVector.length > 0) {
        const highest = (byVector[0] as VectorHit).score;
        const lowest = (byVector[byVector.length - 1] as VectorHit).score;
        for (const hit of byVector) candidate(hit).vector = highest === lowest ? 1 : (hit.score - lowest) / (highest - lowest);
      }

      const scoreOf = (found: Candidate): number =>
        byVector === undefined ? found.text : (weights.text * found.text + weights.vector * found.vector) / (weights.text + weights.vector);
      return [...candidates.values()]
        .map((found) => ({ contentHash: found.contentHash, ordinal: found.ordinal, score: scoreOf(found) }))
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score || (a.contentHash < b.contentHash ? -1 : a.contentHash > b.contentHash ? 1 : a.ordinal - b.ordinal))
        .slice(0, limit)
        .flatMap((hit) => {
          const chunk = text.chunk(hit.contentHash, hit.ordinal);
          return chunk === undefined ? [] : [{ ...hit, text: chunk.text, positions: chunk.positions }];
        });
    },
  });
}
