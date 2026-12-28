import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDerivedStore } from '../../src/derived/index.js';
import type { Position } from '../../src/derived/index.js';
import { openHybridSearch, openTextIndex } from '../../src/index/index.js';
import type { HybridSearch, SearchHit, TextIndex, VectorIndex } from '../../src/index/index.js';

/** Scores by chunk; a chunk is written as 'a0' (the content hash is 64 times the letter, the ordinal is 0). */
type Scores = Readonly<Record<string, number>>;
type Weights = { readonly text: number; readonly vector: number };

const QUERY = '契約 期限';
const QUERY_VECTOR = Float32Array.from([1, 0]);
const DEFAULT_WEIGHTS: Weights = { text: 3, vector: 7 };

const hashOf = (letter: string): string => letter.repeat(64);
const keyOf = (contentHash: string, ordinal: number): string => `${contentHash.slice(0, 1)}${ordinal}`;
const textOf = (key: string): string => `本文 ${key}`;
const positionsOf = (key: string): readonly Position[] => [{ kind: 'line', line: key.charCodeAt(0) * 100 + Number(key.slice(1)) }];

const unused = (): never => {
  throw new Error('the search must not change the index');
};

/** The hits as an index returns them: best first, ties by content hash and ordinal, then the filters. */
function ranked(
  scores: Scores,
  options: { readonly limit?: number; readonly only?: ReadonlySet<string> } | undefined,
  defaultLimit: number,
): { contentHash: string; ordinal: number; score: number }[] {
  return Object.entries(scores)
    .map(([key, score]) => ({ contentHash: hashOf(key.slice(0, 1)), ordinal: Number(key.slice(1)), score }))
    .filter((hit) => options?.only?.has(hit.contentHash) ?? true)
    .sort((a, b) => b.score - a.score || (a.contentHash < b.contentHash ? -1 : a.contentHash > b.contentHash ? 1 : a.ordinal - b.ordinal))
    .slice(0, options?.limit ?? defaultLimit);
}

function fakeText(scores: Scores): TextIndex {
  return {
    add: unused,
    remove: unused,
    has: () => true,
    // The real index returns 20 hits when no limit is given.
    search: (_query, options) =>
      ranked(scores, options, 20).map((hit) => {
        const key = keyOf(hit.contentHash, hit.ordinal);
        return { ...hit, text: textOf(key), positions: positionsOf(key) };
      }),
    chunk: (contentHash, ordinal) => {
      const key = keyOf(contentHash, ordinal);
      return { text: textOf(key), positions: positionsOf(key) };
    },
  };
}

function fakeVectors(scores: Scores): VectorIndex {
  return {
    add: unused,
    remove: unused,
    has: () => true,
    search: (query, options) => {
      expect(query).toBe(QUERY_VECTOR);
      return ranked(scores, options, Number.POSITIVE_INFINITY);
    },
  };
}

function open(text: Scores, vectors: Scores, weights: Weights = DEFAULT_WEIGHTS): { readonly search: HybridSearch; readonly queries: string[] } {
  const queries: string[] = [];
  const search = openHybridSearch({
    text: fakeText(text),
    vectors: {
      index: fakeVectors(vectors),
      embedder: {
        embedQuery: async (query) => {
          queries.push(query);
          return QUERY_VECTOR;
        },
      },
    },
    weights,
  });
  return { search, queries };
}

function expectHits(hits: readonly SearchHit[], expected: ReadonlyArray<readonly [string, number]>): void {
  expect(hits.map((hit) => keyOf(hit.contentHash, hit.ordinal))).toEqual(expected.map(([key]) => key));
  expected.forEach(([key, score], index) => {
    const actual = (hits[index] as SearchHit).score;
    expect(Math.abs(actual - score), `${key}: ${actual} must be ${score}`).toBeLessThanOrEqual(1e-9);
  });
}

// t: a0 1, a1 0.5, b0 0.25, d0 0.75    v: a0 0, a1 0.5, b0 1, c0 0.25, e0 0
const TEXT: Scores = { a0: 4, a1: 2, b0: 1, d0: 3 };
const VECTORS: Scores = { a0: 0.25, a1: 0.5, b0: 0.75, c0: 0.375, e0: 0.25 };

describe('全文検索と埋め込みの統合(openHybridSearch)', () => {
  describe('統合の点', () => {
    it('F-002/AC-20 点は (wt·t + wv·v) / (wt + wv) で、高い順。片方にしか出ないチャンクも入り、点が 0 のものは入らない', async () => {
      const { search, queries } = open(TEXT, VECTORS);

      expectHits(await search.search(QUERY), [
        ['b0', 0.775],
        ['a1', 0.5],
        ['a0', 0.3],
        ['d0', 0.225],
        ['c0', 0.175],
      ]);
      expect(queries).toEqual([QUERY]);
    });

    it('F-002/AC-20 比率の和が 1 でも 10 でも、同じ比なら同じ点', async () => {
      const tenth = await open(TEXT, VECTORS, { text: 0.3, vector: 0.7 }).search.search(QUERY);

      expectHits(tenth, [
        ['b0', 0.775],
        ['a1', 0.5],
        ['a0', 0.3],
        ['d0', 0.225],
        ['c0', 0.175],
      ]);
    });

    it('F-002/AC-20 埋め込みの点は、負の値を含んでも最小値と最大値で 0〜1 にそろえる', async () => {
      const { search } = open({}, { a0: -0.5, a1: 0.5, a2: 0 });

      expectHits(await search.search(QUERY), [
        ['a1', 0.7],
        ['a2', 0.35],
      ]);
    });

    it.each([
      ['1 件だけ', { a0: 0.4 }, [['a0', 0.7]]],
      ['3 件が同じ', { b0: 0.4, a1: 0.4, a0: 0.4 }, [['a0', 0.7], ['a1', 0.7], ['b0', 0.7]]],
    ] as ReadonlyArray<readonly [string, Scores, ReadonlyArray<readonly [string, number]>]>)(
      'F-002/AC-20 埋め込みの点が全部同じ値(%s)なら v は 1',
      async (_label, vectors, expected) => {
        expectHits(await open({}, vectors).search.search(QUERY), expected);
      },
    );

    it('F-002/AC-20 同じ点は、どちらの索引から来ても contentHash・ordinal の順', async () => {
      // text only: b0, c1 (t = 1); vectors only: a0, c0 (v = 1), d0 (v = 0)
      const { search } = open({ b0: 2, c1: 2 }, { a0: 0.9, c0: 0.9, d0: 0.1 }, { text: 1, vector: 1 });

      expectHits(await search.search(QUERY), [
        ['a0', 0.5],
        ['b0', 0.5],
        ['c0', 0.5],
        ['c1', 0.5],
      ]);
    });

    it('F-002/AC-20 どちらの索引にも当たらなければ空', async () => {
      expect(await open({}, {}).search.search(QUERY)).toEqual([]);
    });
  });

  describe('比率', () => {
    it('F-002/AC-20 1:0 は全文検索だけの順番と点になる', async () => {
      expectHits(await open(TEXT, VECTORS, { text: 1, vector: 0 }).search.search(QUERY), [
        ['a0', 1],
        ['d0', 0.75],
        ['a1', 0.5],
        ['b0', 0.25],
      ]);
    });

    it('F-002/AC-20 0:1 は埋め込みだけの順番と点になる', async () => {
      expectHits(await open(TEXT, VECTORS, { text: 0, vector: 1 }).search.search(QUERY), [
        ['b0', 1],
        ['a1', 0.5],
        ['c0', 0.25],
      ]);
    });
  });

  describe('埋め込みが使えないとき', () => {
    const TEXT_ONLY = [
      ['a0', 1],
      ['d0', 0.75],
      ['a1', 0.5],
      ['b0', 0.25],
    ] as const;

    it('F-002/AC-37 vectors が無ければ、全文検索だけで返す(点は t)', async () => {
      const search = openHybridSearch({ text: fakeText(TEXT), weights: DEFAULT_WEIGHTS });

      expectHits(await search.search(QUERY), TEXT_ONLY);
      expectHits(await search.search(QUERY, { limit: 1, only: new Set([hashOf('a')]) }), [['a0', 1]]);
    });

    it('F-002/AC-37 embedQuery が失敗した回は、onVectorError を呼び、全文検索だけで返す。次の回は埋め込みも使う', async () => {
      const failure = new Error('the worker stopped');
      const errors: unknown[] = [];
      let calls = 0;
      const search = openHybridSearch({
        text: fakeText(TEXT),
        vectors: {
          index: fakeVectors(VECTORS),
          embedder: {
            embedQuery: async () => {
              calls += 1;
              if (calls === 1) throw failure;
              return QUERY_VECTOR;
            },
          },
        },
        weights: DEFAULT_WEIGHTS,
        onVectorError: (error) => errors.push(error),
      });

      expectHits(await search.search(QUERY), TEXT_ONLY);
      expect(errors).toEqual([failure]);

      expect((await search.search(QUERY)).map((hit) => keyOf(hit.contentHash, hit.ordinal))).toEqual(['b0', 'a1', 'a0', 'd0', 'c0']);
      expect(errors).toHaveLength(1);
    });

    it('F-002/AC-37 onVectorError を渡さなくても、embedQuery の失敗で検索は失敗しない', async () => {
      const search = openHybridSearch({
        text: fakeText(TEXT),
        vectors: { index: fakeVectors(VECTORS), embedder: { embedQuery: () => Promise.reject(new Error('the worker stopped')) } },
        weights: DEFAULT_WEIGHTS,
      });

      expectHits(await search.search(QUERY), TEXT_ONLY);
    });
  });

  describe('結果と絞り込み', () => {
    it('F-002/AC-20 text と positions は、そのチャンクのもの(埋め込みだけに出るチャンクも)', async () => {
      const hits = await open(TEXT, VECTORS).search.search(QUERY);

      expect(hits).toHaveLength(5);
      for (const hit of hits) {
        const key = keyOf(hit.contentHash, hit.ordinal);
        expect(hit.contentHash).toBe(hashOf(key.slice(0, 1)));
        expect(hit.text).toBe(textOf(key));
        expect(hit.positions).toEqual(positionsOf(key));
      }
    });

    it('F-002/AC-20 limit は、統合した後の点の高い方からの件数', async () => {
      expectHits(await open(TEXT, VECTORS).search.search(QUERY, { limit: 2 }), [
        ['b0', 0.775],
        ['a1', 0.5],
      ]);
    });

    it('F-002/AC-20 limit の既定は 20 で、埋め込みの最小値は 20 件より後のチャンクからも取る', async () => {
      const vectors = Object.fromEntries(Array.from({ length: 25 }, (_, ordinal) => [`a${ordinal}`, ordinal / 32]));

      const hits = await open({}, vectors, { text: 0, vector: 1 }).search.search(QUERY);

      expectHits(hits, Array.from({ length: 20 }, (_, index) => [`a${24 - index}`, (24 - index) / 24] as const));
    });

    it('F-002/AC-20 全文検索で 21 番目より後のチャンクも、埋め込みの点と合わせて順位を決める', async () => {
      // a24 is the last of the 25 text hits, and the best by the vectors.
      const text = Object.fromEntries(Array.from({ length: 25 }, (_, ordinal) => [`a${ordinal}`, 25 - ordinal]));
      const vectors = Object.fromEntries(Array.from({ length: 25 }, (_, ordinal) => [`a${ordinal}`, ordinal === 24 ? 0.9 : 0.1]));

      const hits = await open(text, vectors).search.search(QUERY);

      expect(hits).toHaveLength(20);
      expectHits(hits.slice(0, 2), [
        ['a24', 0.3 / 25 + 0.7],
        ['a0', 0.3],
      ]);
    });

    it('F-002/AC-20 only は両方の索引に効き、最大値・最小値もその中で決まる', async () => {
      // Without d0 the best text score is 2 (a1), without b0 the best vector score is 0.5 (a1).
      const { search } = open({ a1: 2, c0: 1, d0: 4 }, { a0: 0.25, a1: 0.5, b0: 0.75, c0: 0.375, e0: 0 });

      expectHits(await search.search(QUERY, { only: new Set([hashOf('a'), hashOf('c')]) }), [
        ['a1', 1],
        ['c0', 0.5],
      ]);
    });

    it('F-002/AC-20 空の検索語は空の配列を返し、embedQuery を呼ばない', async () => {
      const { search, queries } = open(TEXT, VECTORS);

      expect(await search.search('')).toEqual([]);
      expect(queries).toEqual([]);
    });
  });
});

describe('全文検索の索引からチャンクを引く(TextIndex.chunk)', () => {
  it('F-002/AC-20 そのチャンクの text と positions を返し、無ければ undefined', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-hybrid-search-'));
    const store = openDerivedStore({ derivedPath: path.join(root, 'derived') });
    try {
      const index = openTextIndex({
        ledger: store.ledger,
        tokenizer: { versions: {}, tokens: (text) => text.split(' ') },
      });
      const second: readonly Position[] = [{ kind: 'line', line: 2 }, { kind: 'line', line: 3 }];
      index.add(hashOf('a'), [
        { ordinal: 0, text: '契約 期限', positions: [{ kind: 'line', line: 1 }] },
        { ordinal: 1, text: '請求 金額', positions: second },
      ]);

      expect(index.chunk(hashOf('a'), 1)).toEqual({ text: '請求 金額', positions: second });
      expect(index.chunk(hashOf('a'), 2)).toBeUndefined();
      expect(index.chunk(hashOf('b'), 0)).toBeUndefined();
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
