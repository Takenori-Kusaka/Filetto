import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDerivedStore } from '../../src/derived/index.js';
import { openHybridSearch, openTextIndex } from '../../src/index/index.js';
import type { HybridSearch, SearchHit, TextIndex, VectorIndex } from '../../src/index/index.js';

type Match = 'words' | 'meaning';
interface Judgement {
  readonly weak: boolean;
  readonly match: (hit: { contentHash: string; ordinal: number }) => Match;
}
type Options = NonNullable<Parameters<HybridSearch['search']>[1]> & { readonly onJudged?: (judgement: Judgement) => void };

/** Similarities by chunk; 'a0' is the chunk 0 of the content whose hash is 64 times 'a'. */
type Scores = Readonly<Record<string, number>>;
type Documents = Readonly<Record<string, readonly string[]>>;

const QUERY = '契約 期限';
const QUERY_VECTOR = Float32Array.of(1, 0);

const hashOf = (letter: string): string => letter.repeat(64);
const keyOf = (hit: { readonly contentHash: string; readonly ordinal: number }): string => `${hit.contentHash.slice(0, 1)}${hit.ordinal}`;

/** Exact similarities: real vectors are rounded to 32 bits, so they cannot stand exactly on a border. */
function fakeVectors(scores: Scores): VectorIndex {
  const unused = (): never => {
    throw new Error('the search must not change the index');
  };
  return {
    add: unused,
    remove: unused,
    has: () => true,
    search: (_query, options) =>
      Object.entries(scores)
        .map(([key, score]) => ({ contentHash: hashOf(key.slice(0, 1)), ordinal: Number(key.slice(1)), score }))
        .filter((hit) => options?.only?.has(hit.contentHash) ?? true)
        .sort((a, b) => b.score - a.score || (a.contentHash < b.contentHash ? -1 : a.contentHash > b.contentHash ? 1 : a.ordinal - b.ordinal))
        .slice(0, options?.limit),
  };
}

describe('「言葉が一致」と「近い内容」、見つからないときの判定(openHybridSearch の onJudged)', () => {
  let root: string;
  let store: ReturnType<typeof openDerivedStore>;
  let text: TextIndex;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-hybrid-judgement-'));
    store = openDerivedStore({ derivedPath: path.join(root, 'derived') });
    // The real index: how the search learns the words of a chunk is not part of the contract
    text = openTextIndex({
      ledger: store.ledger,
      tokenizer: { versions: {}, tokens: (value) => value.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '') },
    });
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function put(documents: Documents): void {
    for (const [letter, chunks] of Object.entries(documents)) text.add(hashOf(letter), chunks.map((chunk, ordinal) => ({ ordinal, text: chunk, positions: [] })));
  }

  /** `scores` undefined: the model cannot be used */
  const open = (scores: Scores | undefined, embedQuery: () => Promise<Float32Array> = async () => QUERY_VECTOR): HybridSearch =>
    openHybridSearch({
      text,
      weights: { text: 3, vector: 7 },
      ...(scores === undefined ? {} : { vectors: { index: fakeVectors(scores), embedder: { embedQuery } } }),
    });

  interface Judged {
    readonly hits: readonly SearchHit[];
    readonly weak: boolean;
    /** chunk → match, in the order of the hits */
    readonly matches: ReadonlyArray<readonly [string, Match]>;
  }

  async function judged(search: HybridSearch, query: string, rest: Options = {}): Promise<Judged> {
    const judgements: Judgement[] = [];
    const options: Options = { ...rest, onJudged: (judgement) => judgements.push(judgement) };
    const hits = await search.search(query, options);
    expect(judgements, 'onJudged must be called once').toHaveLength(1);
    const { weak, match } = judgements[0] as Judgement;
    return { hits, weak, matches: hits.map((hit) => [keyOf(hit), match({ contentHash: hit.contentHash, ordinal: hit.ordinal })] as const) };
  }

  describe('類似度の境', () => {
    it.each([
      [-0.5, 'none'],
      [0.2999, 'none'],
      [0.3, 'weak'],
      [0.3999, 'weak'],
      [0.4, 'sure'],
      [0.9, 'sure'],
    ] as const)('F-007/AC-11 F-007/AC-12 言葉が一致するチャンクが無く、最高値が %d なら %s', async (best, expected) => {
      put({ a: ['請求 金額'], b: ['契約 だけ'] });
      const { weak, matches } = await judged(open({ a0: best, b0: -0.9 }), QUERY);

      expect(weak).toBe(expected === 'weak');
      expect(matches).toEqual(expected === 'none' ? [] : [['a0', 'meaning'], ['b0', 'meaning']]);
    });

    it('F-007/AC-12 確かさが低い回も、順番と点はいままでと同じ', async () => {
      put({ a: ['請求'], b: ['契約'], c: ['金額'] });
      const { hits, weak } = await judged(open({ a0: 0.375, b0: 0.125, c0: 0.25 }), QUERY);

      expect(weak).toBe(true);
      expect(hits.map(keyOf)).toEqual(['a0', 'c0', 'b0']);
      [0.7, 0.35, 0.3].forEach((score, index) => expect(hits[index]?.score).toBeCloseTo(score, 9));
    });

    it('F-007/AC-11 onJudged を渡さなくても、0.30 未満なら 0 件で、0.30 なら返す', async () => {
      put({ a: ['契約 だけ'] });

      expect(await open({ a0: 0.2999 }).search(QUERY)).toEqual([]);
      expect((await open({ a0: 0.3 }).search(QUERY)).map(keyOf)).toEqual(['a0']);
    });
  });

  describe('言葉が一致', () => {
    it.each([0.1, 0.35, 0.5])('F-007/AC-10 F-007/AC-11 F-007/AC-12 1 つでも在れば、最高値が %d でも、いままでと同じ結果で weak は false', async (best) => {
      put({ a: ['契約 の 期限 は 三月'], b: ['契約 だけ'], c: ['請求'] });
      const { hits, weak, matches } = await judged(open({ a0: 0.05, b0: 0.01, c0: best }), QUERY);

      expect(weak).toBe(false);
      expect(new Map(matches)).toEqual(new Map([['a0', 'words'], ['b0', 'meaning'], ['c0', 'meaning']]));
      expect(hits[0] === undefined ? undefined : keyOf(hits[0])).toBe('c0');
      expect(hits[0]?.score).toBeCloseTo(0.7, 9);
    });

    it('F-007/AC-10 言葉が、同じ文書の別々のチャンクに分かれていれば、一致ではない', async () => {
      put({ a: ['契約', '期限'] });

      expect((await judged(open({ a0: 0.5, a1: 0.5 }), QUERY)).matches).toEqual([['a0', 'meaning'], ['a1', 'meaning']]);
      expect((await judged(open({ a0: 0.2, a1: 0.2 }), QUERY)).hits).toEqual([]);
    });

    it('F-007/AC-10 検索語の中で重なる言葉は 1 つに数え、チャンクの中で重なる言葉で足りない言葉を補わない', async () => {
      put({ a: ['契約 期限'], b: ['契約 契約 契約'] });
      const { weak, matches } = await judged(open({ a0: 0.2, b0: 0.2 }), '契約 契約 期限');

      expect(weak).toBe(false);
      expect(new Map(matches)).toEqual(new Map([['a0', 'words'], ['b0', 'meaning']]));

      // Two words in the chunk, but only one of the two that are asked for
      const only = new Set([hashOf('b')]);
      expect((await judged(open({ a0: 0.2, b0: 0.2 }), '契約 契約 期限', { only })).hits).toEqual([]);
    });

    it('F-007/AC-11 一致するチャンクが limit で結果に入らなくても、対象に在れば 0 件にせず、weak も false', async () => {
      put({ a: ['契約 期限'], b: ['請求'] });
      for (const best of [0.2, 0.35]) {
        const { weak, matches } = await judged(open({ a0: 0.1, b0: best }), QUERY, { limit: 1 });
        expect(weak).toBe(false);
        expect(matches).toEqual([['b0', 'meaning']]);
      }
    });

    it('F-007/AC-10 F-007/AC-11 一致するチャンクより全文検索の点が高いチャンクが 300 在っても、一致を見落とさない', async () => {
      const partial = Array.from({ length: 300 }, (_, index) => (index % 2 === 0 ? '契約 契約 契約' : '期限 期限 期限'));
      const long = `契約 期限 ${Array.from({ length: 3000 }, (_, index) => `語${index}`).join(' ')}`;
      put({ a: partial, b: [long] });
      // The premise of this test: the chunk is behind all the others
      expect(text.search(QUERY, { limit: 300 }).map((hit) => hit.contentHash)).not.toContain(hashOf('b'));
      const scores: Record<string, number> = { b0: 0.2 };
      partial.forEach((_, index) => (scores[`a${index}`] = 0.1));

      const { weak, matches } = await judged(open(scores), QUERY);

      expect(weak).toBe(false);
      expect(matches).toHaveLength(20);
      expect(matches[0]).toEqual(['b0', 'words']);
    });
  });

  describe('言葉が 0 個の検索語', () => {
    it.each([
      [0.2, []],
      [0.3, []],
      [0.35, []],
      [0.3999, []],
      [0.4, [['a0', 'meaning']]],
      [0.5, [['a0', 'meaning']]],
    ] as const)('F-007/AC-10 F-007/AC-11 F-007/AC-12 どのチャンクも一致せず、最高値 %d で判定する(0.40 未満は 0 件。weak はいつも false)', async (best, matches) => {
      put({ a: ['契約 期限'] });
      const result = await judged(open({ a0: best }), '?!');

      expect(result.weak).toBe(false);
      expect(result.matches).toEqual(matches);
    });
  });

  describe('検索語の言葉のどれも文書に無い場合', () => {
    it.each([
      [0.2999, []],
      [0.3, []],
      [0.3999, []],
      [0.4, [['a0', 'meaning']]],
    ] as const)('F-007/AC-11 F-007/AC-12 最高値 %d で判定する(0.40 未満は 0 件。weak はいつも false)', async (best, matches) => {
      put({ a: ['請求 金額'] });
      const search = open({ a0: best });
      const result = await judged(search, QUERY);

      expect(result.weak).toBe(false);
      expect(result.matches).toEqual(matches);
      // The same without onJudged
      expect(await search.search(QUERY)).toEqual(result.hits);
    });

    it.each(['契約', '期限'])('F-007/AC-12 言葉が 1 つ(%s)だけ、類似度の低い別の文書に在れば、返して weak は true', async (word) => {
      put({ a: ['請求 金額'], b: [word] });
      for (const best of [0.3, 0.3999]) {
        const { weak, matches } = await judged(open({ a0: best, b0: 0.01 }), QUERY);
        expect(weak).toBe(true);
        expect(new Map(matches)).toEqual(new Map([['a0', 'meaning'], ['b0', 'meaning']]));
      }
    });

    it.each([
      [0.3, []],
      [0.3999, []],
      [0.4, [['a0', 'meaning']]],
    ] as const)('F-007/AC-12 only の範囲の外にだけ在る言葉は、在ると数えない(最高値 %d)', async (best, matches) => {
      put({ a: ['請求 金額'], b: ['契約 だけ'] });
      const search = open({ a0: best, b0: 0.01 });
      const result = await judged(search, QUERY, { only: new Set([hashOf('a')]) });

      expect(result.weak).toBe(false);
      expect(result.matches).toEqual(matches);
      // The word is really there for a search of everything
      expect((await judged(search, QUERY)).weak).toBe(best < 0.4);
      expect((await judged(search, QUERY)).hits).toHaveLength(2);
    });
  });

  describe('only で絞った場合', () => {
    const only = new Set([hashOf('a')]);

    it.each([
      [0.2, false, []],
      [0.35, true, [['a0', 'meaning']]],
      [0.5, false, [['a0', 'meaning']]],
    ] as const)('F-007/AC-11 F-007/AC-12 範囲の外の一致する言葉も高い類似度も使わず、範囲の中の最高値 %d で判定する(weak は %s)', async (best, weak, matches) => {
      put({ a: ['契約 だけ'], b: ['契約 期限'] });
      const search = open({ a0: best, b0: 0.9 });
      const result = await judged(search, QUERY, { only });

      expect(result.weak).toBe(weak);
      expect(result.matches).toEqual(matches);
      expect((await judged(search, QUERY)).matches).toContainEqual(['b0', 'words']);
    });

    it('F-007/AC-10 範囲の中に一致する言葉が在れば、最高値が低くても返す', async () => {
      put({ a: ['契約 期限'], b: ['契約'] });
      expect(await judged(open({ a0: 0.1, b0: 0.35 }), QUERY, { only })).toMatchObject({ weak: false, matches: [['a0', 'words']] });
    });
  });

  describe('類似度で判定しない回', () => {
    beforeEach(() => put({ a: ['契約 だけ'], b: ['契約 期限'], c: ['請求'] }));
    const ANY_WORD = new Map([['a0', 'meaning'], ['b0', 'words']]);
    const onlyPartial = { only: new Set([hashOf('a'), hashOf('c')]) };

    it('F-007/AC-13 埋め込みを使えなければ、言葉のどれかを含むものだけを返し、weak は false。match は同じ定義', async () => {
      const search = open(undefined);
      const all = await judged(search, QUERY);

      expect(all.weak).toBe(false);
      expect(new Map(all.matches)).toEqual(ANY_WORD);
      expect(await judged(search, QUERY, onlyPartial)).toMatchObject({ weak: false, matches: [['a0', 'meaning']] });
      expect(await judged(search, '無い')).toMatchObject({ weak: false, hits: [] });
      expect(await judged(search, '?!')).toMatchObject({ weak: false, hits: [] });
    });

    it.each([0.1, 0.35])('F-007/AC-13 埋め込みの計算に失敗した回は判定せず、次の回は最高値 %d で判定する', async (best) => {
      let calls = 0;
      const search = open({ a0: best, c0: 0 }, async () => {
        calls += 1;
        if (calls === 1) throw new Error('the worker stopped');
        return QUERY_VECTOR;
      });

      expect(await judged(search, QUERY, onlyPartial)).toMatchObject({ weak: false, matches: [['a0', 'meaning']] });
      expect(await judged(search, QUERY, onlyPartial)).toMatchObject(best < 0.3 ? { weak: false, hits: [] } : { weak: true, matches: [['a0', 'meaning']] });
    });

    it('F-007/AC-13 対象のチャンクにベクトルが 1 つも無ければ、判定せず、言葉のどれかを含むものを返す', async () => {
      const none = await judged(open({}), QUERY);
      expect(none.weak).toBe(false);
      expect(new Map(none.matches)).toEqual(ANY_WORD);

      // Only a chunk outside `only` has a vector
      expect(await judged(open({ b0: 0.1 }), QUERY, onlyPartial)).toMatchObject({ weak: false, matches: [['a0', 'meaning']] });
    });
  });

  describe('onJudged と結果の形', () => {
    it('F-007/AC-10 空白だけの検索語では onJudged を呼ばない', async () => {
      put({ a: ['契約 期限'] });
      let calls = 0;
      const options: Options = { onJudged: () => (calls += 1) };
      for (const query of ['', '  ', '\u3000\t\n']) expect(await open({ a0: 0.9 }).search(query, options)).toEqual([]);
      expect(calls).toBe(0);
    });

    it('F-007/AC-10 返すものの項目は、onJudged を渡しても変わらない', async () => {
      put({ a: ['契約 期限'], b: ['契約'] });
      const search = open({ a0: 0.5, b0: 0.25 });
      const { hits } = await judged(search, QUERY);

      expect(hits).toHaveLength(2);
      for (const hit of hits) expect(Object.keys(hit).sort()).toEqual(['contentHash', 'ordinal', 'positions', 'score', 'text']);
      expect(await search.search(QUERY)).toEqual(hits);
    });
  });
});
