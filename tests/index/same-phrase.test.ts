import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDerivedStore } from '../../src/derived/index.js';
import { openHybridSearch, openTextIndex, openTokenizer } from '../../src/index/index.js';
import type { HybridSearch, SharedTextIndex, Tokenizer, VectorIndex } from '../../src/index/index.js';

/** Similarities by chunk; 'a0' is the chunk 0 of the content whose hash is 64 times 'a'. */
type Scores = Readonly<Record<string, number>>;
type Documents = Readonly<Record<string, readonly string[]>>;
type Options = NonNullable<Parameters<HybridSearch['search']>[1]>;

const QUERY_VECTOR = Float32Array.of(1, 0);
const PERMIT = '高知県知事許可';

const hashOf = (letter: string): string => letter.repeat(64);
const onlyOf = (...letters: string[]): ReadonlySet<string> => new Set(letters.map(hashOf));
const keyOf = (hit: { readonly contentHash: string; readonly ordinal: number }): string => `${hit.contentHash.slice(0, 1)}${hit.ordinal}`;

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

describe('検索語の文字の並びをそのまま含む箇所', () => {
  let tokenizer: Tokenizer;
  let root: string;
  let store: ReturnType<typeof openDerivedStore>;
  let text: SharedTextIndex;

  beforeAll(async () => {
    tokenizer = await openTokenizer();
  }, 60_000);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-same-phrase-'));
    store = openDerivedStore({ derivedPath: path.join(root, 'derived') });
    text = openTextIndex({ ledger: store.ledger, tokenizer });
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function put(documents: Documents): void {
    for (const [letter, chunks] of Object.entries(documents)) text.add(hashOf(letter), chunks.map((chunk, ordinal) => ({ ordinal, text: chunk, positions: [] })));
  }

  const phrase = (query: string, only?: ReadonlySet<string>): string[] => text.withSamePhrase(query, only).map(keyOf).sort();
  const words = (query: string, only?: ReadonlySet<string>): string[] =>
    [...text.withAllWords(query, only)].map((key) => `${key.slice(0, 1)}${key.slice(key.indexOf(':') + 1)}`).sort();

  describe('withSamePhrase', () => {
    it('F-007/AC-10 単語の区切りが食い違い、withAllWords で見つからない箇所を返す', () => {
      put({ a: [PERMIT], b: ['東京都の統計'], c: ['請求の金額'] });

      // The premise: the real tokenizer divides the text and the query at different places
      expect(tokenizer.tokens(PERMIT)).not.toContain('県');
      expect(words('高知県')).toEqual([]);
      expect(words('京都')).toEqual([]);

      expect(phrase('高知県')).toEqual(['a0']);
      expect(phrase('京都')).toEqual(['b0']);
      expect(phrase('大阪府')).toEqual([]);
    });

    it('F-007/AC-10 withAllWords で見つかる箇所は返さない', () => {
      put({ a: ['高知県', PERMIT], b: ['京都の観光'] });
      expect(words('高知県')).toEqual(['a0']);
      expect(words('京都')).toEqual(['b0']);

      expect(phrase('高知県')).toEqual(['a1']);
      expect(phrase('京都')).toEqual([]);
    });

    it('F-007/AC-10 言葉の一部だけを含む箇所や、間に別の文字が在る箇所は返さない', () => {
      put({ a: ['高知の名物'], b: ['高知、県知事、許可'], c: ['県知事の高知'] });
      expect(words('高知県')).toEqual([]);

      expect(phrase('高知県')).toEqual([]);
    });

    it.each(['高知県 許可', '許可 高知県', '高知県\u3000許可', '  高知県 \t\n 許可  '])('F-007/AC-10 空白で区切ったすべての並びを、同じチャンクが含むときだけ返す(%j)', (query) => {
      put({ a: [`${PERMIT}の番号`], b: ['高知県知事', '許可の番号'], c: ['愛媛県知事許可'] });
      expect(words(query)).toEqual([]);

      expect(phrase(query)).toEqual(['a0']);
    });

    it('F-007/AC-10 検索語の途中や後ろの記号は、そのままの文字として比べる', () => {
      put({ a: [PERMIT], b: ['東京都・高知県知事'], c: ['東京都、高知県知事'], d: ['(東京都)の統計'] });
      for (const query of ['京都・高知県', '京都)']) expect(words(query)).toEqual([]);

      expect(phrase('高知_知事')).toEqual([]);
      expect(phrase('高知%許可')).toEqual([]);
      expect(phrase('京都・高知県')).toEqual(['b0']);
      expect(phrase('京都)')).toEqual(['d0']);
    });

    // A known limit: a query that does not start in an indexed word may find nothing
    it.each(['%', '_', '?!', '・', '% ・'])('F-007/AC-10 記号だけの検索語(%j)は、例外にならない', (query) => {
      put({ a: ['達成率50%'], b: ['東京都・高知県知事'] });

      expect(() => text.withSamePhrase(query)).not.toThrow();
      expect(() => text.withSamePhrase(query, onlyOf('a'))).not.toThrow();
    });

    it.each([
      ['全角の英字の検索語', 'ｓｅｒｖｅｒ県', 'server県知事'],
      ['全角の英字の本文', 'server県', 'ｓｅｒｖｅｒ県知事'],
      ['大文字の検索語', 'SERVER県', 'server県知事'],
      ['大文字の本文', 'server県', 'Server県知事'],
      ['半角の片仮名の検索語', 'ｻｰﾊﾞ', 'ファイルサーバー'],
      ['半角の片仮名の本文', 'サーバ', 'ﾌｧｲﾙｻｰﾊﾞｰ'],
      ['本文の改行', '高知県', '高知\n県知事許可'],
      ['本文の CRLF', '高知県', '高知\r\n県知事許可'],
      ['本文の空白', '高知県', '高知 県知事許可'],
      ['本文の全角の空白とタブ', '高知県', '高知\u3000\t県知事許可'],
      ['単語の途中の改行', '高知県', '高\n知県知事許可'],
    ])('F-007/AC-10 表記の違いを無視する: %s', (_name, query, body) => {
      put({ a: [body], b: ['請求の金額'] });
      expect(words(query)).toEqual([]);

      expect(phrase(query)).toEqual(['a0']);
    });

    describe('英字と数字は、単語や数の途中に当てない', () => {
      // Found by either way: a whole word may also be found by its words
      const found = (query: string): string[] => [...new Set([...words(query), ...phrase(query)])].sort();

      it.each([
        ['photo', 'exifphoto'],
        ['photo', 'photos'],
        ['京都photo', '東京都photo5'],
        ['photo県', '5photo県知事'],
        ['ｐｈｏｔｏ', 'ＥＸＩＦＰＨＯＴＯ'],
        ['photo県', 'exifphoto県知事'],
        ['caf', 'café'],
        ['фото', 'фотография'],
        ['граф', 'фотограф'],
        ['αλφα', 'αλφαβητο'],
        ['5年', '15年'],
        ['５年', '１５年'],
        ['5県', 'A5県知事'],
        ['27年', '2027年'],
        ['許可5', '許可51号'],
        ['京都5', '東京都51区'],
      ])('F-007/AC-10 %j は %j に当たらない', (query, body) => {
        put({ a: [body] });
        expect(found(query)).toEqual([]);
      });

      it.each([
        ['2027年', '令和と2027年'],
        ['5年', '令和5年'],
        ['photo', '写真photo一覧'],
        ['photo', 'exif photo'],
        ['京都', '東京都'],
      ])('F-007/AC-10 %j は %j に当たる', (query, body) => {
        put({ a: [body] });
        expect(found(query)).toEqual(['a0']);
      });

      // The words do not find these, so only the characters in a row can
      it.each([
        ['日本語に隣り合う英字', 'photo県', '写真photo県知事'],
        ['日本語に隣り合う数字', '京都5', '東京都5区'],
        ['記号に隣り合う英字', 'photo県', 'exif-photo県知事'],
        ['英字の間の空白は区切り', 'photo県', 'exif photo県知事'],
        ['英字の間の空白の数と改行', 'photo県', 'exif \r\n\u3000 photo県知事'],
        ['数字の間の空白は区切り', '5県', '12 5県知事'],
        ['英字と日本語の間の空白は無視', 'photo県', 'photo \n県知事'],
        ['途中の箇所の後に、正しい箇所も在る', 'photo県', 'exifphoto県知事とphoto県知事'],
      ])('F-007/AC-10 withSamePhrase が見つける: %s', (_name, query, body) => {
        put({ a: [body] });
        expect(words(query)).toEqual([]);

        expect(phrase(query)).toEqual(['a0']);
      });
    });

    it('F-007/AC-10 only の範囲の中だけから返す', () => {
      put({ a: [PERMIT], b: ['請求', PERMIT], c: ['請求'] });

      expect(phrase('高知県')).toEqual(['a0', 'b1']);
      expect(phrase('高知県', onlyOf('b', 'c'))).toEqual(['b1']);
      expect(phrase('高知県', onlyOf('c'))).toEqual([]);
      expect(phrase('高知県', new Set())).toEqual([]);
    });

    it('F-007/AC-10 消した内容と、置き換える前の内容は返さない', () => {
      put({ a: [PERMIT], b: [PERMIT, PERMIT], c: [PERMIT] });
      expect(phrase('高知県')).toEqual(['a0', 'b0', 'b1', 'c0']);

      expect(text.remove(hashOf('a'))).toBe(true);
      put({ b: ['東京都の統計'] });

      expect(phrase('高知県')).toEqual(['c0']);
      expect(phrase('京都')).toEqual(['b0']);
    });

    it('F-007/AC-10 開き直した索引でも、同じ箇所を返す', () => {
      put({ a: [PERMIT], b: ['請求'] });
      text = openTextIndex({ ledger: store.ledger, tokenizer });

      expect(phrase('高知県')).toEqual(['a0']);
    });

    it.each(['', ' ', '\u3000\t\r\n'])('F-007/AC-10 空か空白だけの検索語(%j)では空', (query) => {
      put({ a: [PERMIT], b: ['空白 の 在る 本文'] });

      expect(text.withSamePhrase(query)).toEqual([]);
      expect(text.withSamePhrase(query, onlyOf('a'))).toEqual([]);
    });
  });

  describe('openHybridSearch', () => {
    /** `scores` undefined: the model cannot be used */
    const open = (scores: Scores | undefined, embedQuery: () => Promise<Float32Array> = async () => QUERY_VECTOR): HybridSearch =>
      openHybridSearch({
        text,
        weights: { text: 3, vector: 7 },
        ...(scores === undefined ? {} : { vectors: { index: fakeVectors(scores), embedder: { embedQuery } } }),
      });

    async function judged(search: HybridSearch, query: string, rest: Options = {}) {
      const judgements: Parameters<NonNullable<Options['onJudged']>>[0][] = [];
      const hits = await search.search(query, { ...rest, onJudged: (judgement) => void judgements.push(judgement) });
      expect(judgements, 'onJudged must be called once').toHaveLength(1);
      const { weak, match } = judgements[0]!;
      return { hits, weak, matches: hits.map((hit) => [keyOf(hit), match({ contentHash: hit.contentHash, ordinal: hit.ordinal })]) };
    }

    describe('0 件と確かさの判定', () => {
      it.each([-0.5, 0.1, 0.2999, 0.3, 0.35, 0.3999, 0.5])('F-007/AC-10 F-007/AC-11 F-007/AC-12 最高値が %d でも、文字の並びを含む箇所を返し、words で、weak は false', async (best) => {
        put({ a: [PERMIT], b: ['東京都の統計'] });
        for (const [query, key] of [['高知県', 'a0'], ['京都', 'b0']] as const) {
          expect(words(query)).toEqual([]);
          const { hits, weak, matches } = await judged(open({ [key]: best }), query);

          expect(weak).toBe(false);
          expect(matches).toEqual([[key, 'words']]);
          expect(hits[0]?.text).toBe(key === 'a0' ? PERMIT : '東京都の統計');
        }
      });

      it.each([0.2, 0.35])('F-007/AC-10 F-007/AC-11 F-007/AC-12 最高値(%d)が別の箇所のものでも、その箇所にベクトルが無くても、返す', async (best) => {
        put({ a: [PERMIT], b: ['請求の金額'] });
        for (const scores of [{ a0: 0.01, b0: best }, { b0: best }]) {
          const { weak, matches } = await judged(open(scores), '高知県');

          expect(weak).toBe(false);
          expect(matches).toContainEqual(['a0', 'words']);
          expect(matches).not.toContainEqual(['b0', 'words']);
        }
      });

      it('F-007/AC-11 F-007/AC-12 文字の並びもすべての言葉も無ければ、これまでどおり 0.30 未満で 0 件、0.40 未満で weak', async () => {
        // The same words as the permit, but not the same characters in a row
        put({ a: ['高知、県知事、許可'] });

        expect(await judged(open({ a0: 0.2999 }), '高知県')).toMatchObject({ weak: false, matches: [] });
        expect(await judged(open({ a0: 0.3 }), '高知県')).toMatchObject({ weak: true, matches: [['a0', 'meaning']] });
        expect(await judged(open({ a0: 0.4 }), '高知県')).toMatchObject({ weak: false, matches: [['a0', 'meaning']] });
        expect(await judged(open({ a0: 0.2999 }), '大阪府')).toMatchObject({ weak: false, matches: [] });
      });
    });

    it.each([0.2, 0.35])('F-007/AC-11 F-007/AC-12 英字の単語の途中にだけ在る並びは、在ると数えない(最高値 %d)', async (best) => {
      put({ a: ['exifphoto'], b: ['photos'] });
      expect(await judged(open({ a0: best, b0: best }), 'photo')).toMatchObject({ weak: false, matches: [] });
      expect(await judged(open(undefined), 'photo')).toMatchObject({ weak: false, matches: [] });
    });

    describe('順番(意味の近さが同じとき)', () => {
      // undefined: the model cannot be used
      const SIMILARITIES = [0.1, 0.35, 0.6, undefined];
      const same = (score: number | undefined, ...keys: string[]): Scores | undefined =>
        score === undefined ? undefined : Object.fromEntries(keys.map((key) => [key, score]));

      it.each(SIMILARITIES)('F-007/AC-10 すべての言葉を含む箇所が、文字の並びだけの箇所より先(近さ %s)', async (score) => {
        // Ties are broken by the hash, so the one that must be second has the smaller hash
        put({ a: ['東京都の統計'], b: ['京都の観光'] });
        expect(words('京都')).toEqual(['b0']);
        expect(phrase('京都')).toEqual(['a0']);

        expect((await judged(open(same(score, 'a0', 'b0')), '京都')).matches).toEqual([['b0', 'words'], ['a0', 'words']]);
      });

      it.each(SIMILARITIES)('F-007/AC-10 すべての言葉を含む箇所が長く、点が低くても、先(近さ %s)', async (score) => {
        const filler = Array.from({ length: 200 }, (_, index) => `請求${index}`).join('、');
        put({ a: ['東京都の統計と東京都の人口'], b: ['京都の観光', `京都の観光。${filler}`] });
        expect(words('京都')).toEqual(['b0', 'b1']);

        const { matches } = await judged(open(same(score, 'a0', 'b0', 'b1')), '京都');
        expect(matches.map(([key]) => key)).toEqual(['b0', 'b1', 'a0']);
      });

      it.each(SIMILARITIES)('F-007/AC-10 すべての言葉を含む箇所が無ければ、文字の並びを含む箇所が、言葉の一部だけの箇所より先(近さ %s)', async (score) => {
        put({ a: ['高知、高知、高知'], b: ['県の予算'], c: [`請求の金額と期限と契約の一覧。${PERMIT}`] });
        expect(words('高知県')).toEqual([]);

        const { weak, matches } = await judged(open(same(score, 'a0', 'b0', 'c0')), '高知県');
        expect(weak).toBe(false);
        expect(matches[0]).toEqual(['c0', 'words']);
        expect(new Map(matches as [string, string][])).toEqual(new Map([['a0', 'meaning'], ['b0', 'meaning'], ['c0', 'words']]));
      });

      it.each(SIMILARITIES)('F-007/AC-10 検索語の言葉を 1 つも持たない、文字の並びを含む箇所も、言葉の一部だけの箇所より先(近さ %s)', async (score) => {
        put({ a: ['京都の観光'], b: ['東京都と高知県知事'] });
        expect(words('京都 知県')).toEqual([]);
        expect(text.search('京都 知県').map(keyOf)).toEqual(['a0']);

        expect((await judged(open(same(score, 'a0', 'b0')), '京都 知県')).matches).toEqual([['b0', 'words'], ['a0', 'meaning']]);
      });

      it.each(SIMILARITIES)('F-007/AC-10 言葉の一部だけの箇所が 300 在っても、文字の並びを含む箇所が先頭(近さ %s)', async (score) => {
        const partial = Array.from({ length: 300 }, () => '高知、高知、高知');
        const filler = Array.from({ length: 300 }, (_, index) => `請求${index}`).join('、');
        put({ a: partial, b: [`${filler}。${PERMIT}`] });
        // The premise: the chunk is behind all the others in the search by words
        expect(text.search('高知県', { limit: 300 }).map((hit) => hit.contentHash)).not.toContain(hashOf('b'));

        const { matches } = await judged(open(same(score, 'b0', ...partial.map((_, index) => `a${index}`))), '高知県');
        expect(matches).toHaveLength(20);
        expect(matches[0]).toEqual(['b0', 'words']);
      });
    });

    describe('埋め込みを使えないとき', () => {
      beforeEach(() => put({ a: ['東京都の統計'], b: ['請求の金額'] }));

      it('F-007/AC-13 vectors を渡さなくても、文字の並びを含む箇所を返す', async () => {
        // The premise: no word of the query is in the text
        expect(text.search('京都')).toEqual([]);

        expect(await judged(open(undefined), '京都')).toMatchObject({ weak: false, matches: [['a0', 'words']] });
        expect((await open(undefined).search('京都')).map(keyOf)).toEqual(['a0']);
        expect(await judged(open(undefined), '大阪府')).toMatchObject({ weak: false, matches: [] });
      });

      it('F-007/AC-13 埋め込みの計算に失敗した回も返す', async () => {
        const search = open({ a0: 0.1, b0: 0.1 }, async () => {
          throw new Error('the worker stopped');
        });
        expect(await judged(search, '京都')).toMatchObject({ weak: false, matches: [['a0', 'words']] });
      });
    });

    describe('only(認可の範囲)', () => {
      it.each([
        [0.2, false, []],
        [0.35, true, [['a0', 'meaning']]],
        [0.5, false, [['a0', 'meaning']]],
      ] as const)('F-007/AC-11 F-007/AC-12 範囲の外にだけ在る文字の並びは、結果にも判定にも影響しない(最高値 %d)', async (best, weak, matches) => {
        const only = onlyOf('a');
        const search = open({ a0: best, b0: 0.9 });
        // The same words outside, first without the characters in a row, then with them
        put({ a: ['高知の名物'], b: ['高知、県知事、許可'] });
        expect(tokenizer.tokens('高知、県知事、許可')).toEqual(tokenizer.tokens(PERMIT));
        const without = await judged(search, '高知県', { only });
        put({ b: [PERMIT] });
        const result = await judged(search, '高知県', { only });

        expect(result).toMatchObject({ weak, matches });
        expect(result).toEqual(without);
        // It is really there for a search of everything
        expect((await judged(search, '高知県')).matches).toContainEqual(['b0', 'words']);
      });

      it.each([
        [0.35, []],
        [0.5, [['a0', 'meaning']]],
      ] as const)('F-007/AC-12 範囲の中に言葉が 1 つも無ければ、範囲の外の文字の並びを、在ると数えない(最高値 %d)', async (best, matches) => {
        put({ a: ['請求の金額'], b: [PERMIT] });
        expect(await judged(open({ a0: best, b0: 0.9 }), '高知県', { only: onlyOf('a') })).toMatchObject({ weak: false, matches });
      });

      it('F-007/AC-13 埋め込みを使えないときも、範囲の外の箇所を返さない', async () => {
        put({ a: ['請求の金額'], b: ['東京都の統計'] });

        expect(await judged(open(undefined), '京都', { only: onlyOf('a') })).toMatchObject({ weak: false, matches: [] });
        expect((await judged(open(undefined), '京都', { only: onlyOf('b') })).matches).toEqual([['b0', 'words']]);
      });
    });
  });
});
