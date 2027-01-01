/** 全文検索と埋め込みの点を統合した検索(F-002 基準20・37) */
import type { Embedder } from '../embed/index.js';
import { chunkKey } from './text-index.js';
import type { SharedTextIndex, TextHit, TextIndex } from './text-index.js';
import type { VectorHit, VectorIndex } from './vector-index.js';

/** score は統合した点(0〜1) */
export type SearchHit = TextHit;

/** words: 検索語の言葉をすべて含むか、検索語の文字の並びをそのまま含む / meaning: 意味が近いか、言葉の一部だけを含む */
export type Match = 'words' | 'meaning';

export interface Judgement {
  /** すべての言葉を含む箇所が無く、意味もあまり近くない結果だけを返した */
  readonly weak: boolean;
  readonly match: (hit: { readonly contentHash: string; readonly ordinal: number }) => Match;
}

export interface HybridSearchOptions {
  readonly limit?: number;
  readonly only?: ReadonlySet<string>;
  /** その回の結果に、埋め込みを使えなかったときに呼ぶ */
  readonly onTextOnly?: () => void;
  /** 結果を返す前に 1 回呼ぶ */
  readonly onJudged?: (judgement: Judgement) => void;
}

export interface HybridSearch {
  search(query: string, options?: HybridSearchOptions): Promise<readonly SearchHit[]>;
}

const DEFAULT_LIMIT = 20;
/** 全文検索から受け取る候補の数。多くの文書に出る語でも、点の低いチャンクの本文まで読まないようにする */
const TEXT_CANDIDATES = 200;
/** 類似度の最高値がこれに満たなければ、文書に無い話題とみなす。WEAK_BELOW までは、検索語の言葉が 1 つも無いときに限って、無い話題とみなす。2 つの境は見本の 46 件で測った(specs/F-007/spec.md の背景) */
const UNRELATED_BELOW = 0.3;
const WEAK_BELOW = 0.4;
/** 一致の段が 1 つ下の箇所に掛ける値 */
const BELOW = 0.5;

interface Candidate {
  readonly contentHash: string;
  readonly ordinal: number;
  text: number;
  vector: number;
}

export function openHybridSearch(options: {
  /** withAllWords の無い索引では、一致の判定をしない */
  readonly text: TextIndex & Partial<Pick<SharedTextIndex, 'withAllWords' | 'withSamePhrase'>>;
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
    async search(query: string, searchOptions: HybridSearchOptions = {}): Promise<readonly SearchHit[]> {
      if (query.trim() === '') return [];
      const { limit = DEFAULT_LIMIT, only } = searchOptions;
      const byVector = await vectorHits(query, only);
      if (byVector === undefined) searchOptions.onTextOnly?.();

      const byText = text.search(query, { limit: Math.max(limit, TEXT_CANDIDATES), ...(only === undefined ? {} : { only }) });
      const samePhrase = text.withSamePhrase?.(query, only) ?? [];
      const allWords = text.withAllWords?.(query, only);
      const matched = allWords === undefined ? undefined : new Set([...allWords, ...samePhrase.map(chunkKey)]);
      // どちらも点の高い順に並んでいる
      const nearest = matched === undefined || matched.size > 0 ? undefined : byVector?.[0]?.score;
      const unrelated = nearest !== undefined && (nearest < UNRELATED_BELOW || (nearest < WEAK_BELOW && byText.length === 0));
      searchOptions.onJudged?.({
        weak: nearest !== undefined && !unrelated && nearest < WEAK_BELOW,
        match: (hit) => (matched?.has(chunkKey(hit)) === true ? 'words' : 'meaning'),
      });
      if (unrelated) return [];

      const candidates = new Map<string, Candidate>();
      const candidate = (hit: { readonly contentHash: string; readonly ordinal: number }): Candidate => {
        const key = chunkKey(hit);
        let found = candidates.get(key);
        if (found === undefined) candidates.set(key, (found = { contentHash: hit.contentHash, ordinal: hit.ordinal, text: 0, vector: 0 }));
        return found;
      };
      const highestText = byText[0]?.score ?? 0;
      for (const hit of byText) candidate(hit).text = hit.score / highestText;
      if (samePhrase.length > 0) {
        // すべての言葉を含む箇所、文字の並びだけを含む箇所、言葉の一部を含む箇所の順にする。文字の並びだけの一致には「京都」と「東京都」のようなものも混ざる
        const whole = byText.filter((hit) => allWords?.has(chunkKey(hit)) === true);
        if (whole.length === 0) for (const found of candidates.values()) found.text *= BELOW;
        const phraseScore = whole.length === 0 ? 1 : BELOW * Math.min(...whole.map((hit) => hit.score / highestText));
        for (const hit of samePhrase) candidate(hit).text = phraseScore;
      }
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
