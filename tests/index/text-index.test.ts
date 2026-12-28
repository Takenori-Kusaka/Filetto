import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDerivedStore } from '../../src/derived/index.js';
import type { DerivedStore, Position } from '../../src/derived/index.js';
import { openTextIndex, openTokenizer } from '../../src/index/index.js';
import type { Chunk, TextHit, TextIndex, Tokenizer } from '../../src/index/index.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

/** A valid content hash made from a number; the order of the hashes is the order of the numbers. */
function hash(number: number): string {
  return number.toString(16).padStart(64, '0');
}

/** Chunks with the ordinals 0, 1, 2, ... */
function chunksOf(...texts: string[]): Chunk[] {
  return texts.map((text, ordinal) => ({ ordinal, text, positions: [{ kind: 'line', line: ordinal + 1 }] }));
}

/** Splits at white space only, and records every text it was called with. */
function spaceTokenizer(): Tokenizer & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    versions: { tokenizer: 'space 1' },
    tokens(text: string): readonly string[] {
      calls.push(text);
      return text.split(/\s+/).filter((word) => word !== '');
    },
  };
}

function keys(hits: readonly TextHit[]): string[] {
  return hits.map((hit) => `${hit.contentHash}#${hit.ordinal}`);
}

function scoreOf(hits: readonly TextHit[], contentHash: string, ordinal = 0): number {
  const hit = hits.find((candidate) => candidate.contentHash === contentHash && candidate.ordinal === ordinal);
  if (hit === undefined) throw new Error(`no hit for ${contentHash}#${ordinal}`);
  return hit.score;
}

function expectScore(actual: number, expected: number): void {
  expect(Math.abs(actual - expected), `${actual} must be ${expected}`).toBeLessThanOrEqual(1e-9);
}

function expectSameHits(actual: readonly TextHit[], expected: readonly TextHit[]): void {
  expect(keys(actual)).toEqual(keys(expected));
  actual.forEach((hit, index) => expectScore(hit.score, (expected[index] as TextHit).score));
}

describe('全文検索の索引', () => {
  let tempRoot: string;
  let opened: DerivedStore[];
  let kuromoji: Tokenizer;

  function openStore(name = 'derived'): DerivedStore {
    const store = openDerivedStore({ derivedPath: path.join(tempRoot, name) });
    opened.push(store);
    return store;
  }

  function openIndex(tokenizer: Tokenizer = spaceTokenizer(), name = 'derived'): TextIndex {
    return openTextIndex({ ledger: openStore(name).ledger, tokenizer });
  }

  beforeAll(async () => {
    kuromoji = await openTokenizer();
  }, 60_000);

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-text-index-')));
    opened = [];
  });

  afterEach(() => {
    for (const store of opened) {
      try {
        store.close();
      } catch {
        // cleanup only
      }
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[4] 分かち書き(openTokenizer)', () => {
    it('F-002/AC-40 「契約書を確認しました」は「契約」と「確認」を含み、助詞の「を」を含まない', () => {
      const tokens = kuromoji.tokens('契約書を確認しました');

      expect(tokens).toContain('契約');
      expect(tokens).toContain('確認');
      expect(tokens).not.toContain('を');
    });

    it.each([
      ['請求書を送った', '送る', '送っ'],
      ['仕様書を読みました', '読む', '読み'],
      ['昨日の会議で決めた', '決める', '決め'],
    ])('F-002/AC-40 動詞は原形にする(%s → %s)', (text, base, surface) => {
      const tokens = kuromoji.tokens(text);

      expect(tokens).toContain(base);
      expect(tokens).not.toContain(surface);
    });

    it('F-002/AC-40 記号を含まない', () => {
      const tokens = kuromoji.tokens('「契約」、(請求)。会議!?');

      expect(tokens).toEqual(['契約', '請求', '会議']);
    });

    it('F-002/AC-40 単語の順番と重なりを保つ', () => {
      expect(kuromoji.tokens('契約と請求と契約')).toEqual(['契約', '請求', '契約']);
    });

    it('F-002/AC-40 英字は小文字にする(辞書に無い語も落とさない)', () => {
      expect(kuromoji.tokens('Filetto SERVER')).toEqual(['filetto', 'server']);
    });

    it('F-002/AC-40 全角の英数字は半角にそろえる', () => {
      expect(kuromoji.tokens('ＳＥＲＶＥＲ')).toEqual(kuromoji.tokens('server'));
      // How the digits are divided into words is not fixed here.
      expect(kuromoji.tokens('ＡＢＣ１２３').join('')).toBe('abc123');
    });

    it.each([[''], ['、。'], ['。!?「」'], ['!!! ---'], ['   ']])('F-002/AC-40 空文字・記号だけ(%j)なら空', (text) => {
      expect(kuromoji.tokens(text)).toEqual([]);
    });

    it('F-002/AC-18 versions に、使った道具の名前と版が在る', () => {
      expect(Object.values(kuromoji.versions)).toContain('kuromojin 3.1.0');
    });
  });

  describe('[5] 2 文字の日本語の名詞', () => {
    const documents = [
      '契約書を確認しました。',
      '請求書を送った。',
      '来週の会議は中止です。',
      '秘密保持契約を結ぶ。',
      '昨日の会議で決めた。',
      '請求額の内訳を見る。',
      '本日は晴れです。',
      '社員旅行の写真を配る。',
    ];

    it.each([
      ['契約', [0, 3]],
      ['請求', [1, 5]],
      ['会議', [2, 4]],
    ] as ReadonlyArray<readonly [string, readonly number[]]>)(
      'F-002/AC-40 「%s」で、その語を含むチャンクだけが当たる',
      (query, expected) => {
        const index = openIndex(kuromoji);
        documents.forEach((text, number) => index.add(hash(number), chunksOf(text)));

        const found = index.search(query).map((hit) => hit.contentHash);

        expect([...found].sort()).toEqual(expected.map(hash));
      },
    );
  });

  describe('[6] 点の順', () => {
    it('F-002/AC-18 語が多く出る短いチャンクが、1 回だけ出る長いチャンクより上に来る', () => {
      const index = openIndex();
      index.add(HASH_A, chunksOf('x one two three four five six seven eight nine'));
      index.add(HASH_B, chunksOf('x x x one'));
      index.add(HASH_C, chunksOf('one two three'));

      const hits = index.search('x');

      expect(keys(hits)).toEqual([`${HASH_B}#0`, `${HASH_A}#0`]);
      expect(scoreOf(hits, HASH_B)).toBeGreaterThan(scoreOf(hits, HASH_A));
    });

    it('F-002/AC-18 まれな語が、ありふれた語より強く効く', () => {
      const index = openIndex();
      for (let number = 0; number < 5; number += 1) index.add(hash(number), chunksOf('common filler'));
      index.add(hash(9), chunksOf('rare filler'));

      const hits = index.search('common rare');

      expect(hits).toHaveLength(6);
      expect(hits[0]?.contentHash).toBe(hash(9));
      expect(scoreOf(hits, hash(9))).toBeGreaterThan(scoreOf(hits, hash(0)));
    });

    it('F-002/AC-18 文書が 1 件だけでも、当たったチャンクの点は 0 より大きい', () => {
      const index = openIndex();
      index.add(HASH_A, chunksOf('x y'));

      const hits = index.search('x');

      expect(keys(hits)).toEqual([`${HASH_A}#0`]);
      expect(scoreOf(hits, HASH_A)).toBeGreaterThan(0);
    });

    it('F-002/AC-18 全件に出る語でも、当たったチャンクの点は 0 より大きい', () => {
      const index = openIndex();
      for (let number = 0; number < 8; number += 1) index.add(hash(number), chunksOf(`x word${number}`));

      const hits = index.search('x');

      expect(hits).toHaveLength(8);
      for (const hit of hits) expect(hit.score).toBeGreaterThan(0);
    });

    it('F-002/AC-18 同じ点のときは contentHash・ordinal の順で、加えた順に依らず毎回同じ', () => {
      const index = openIndex();
      index.add(HASH_C, chunksOf('x y', 'x z'));
      index.add(HASH_A, chunksOf('x y', 'x z', 'x w'));
      index.add(HASH_B, chunksOf('x y'));
      const expected = [`${HASH_A}#0`, `${HASH_A}#1`, `${HASH_A}#2`, `${HASH_B}#0`, `${HASH_C}#0`, `${HASH_C}#1`];

      expect(keys(index.search('x'))).toEqual(expected);
      expect(keys(index.search('x'))).toEqual(expected);
    });
  });

  describe('[7] BM25 の式', () => {
    /*
     * Three chunks in two documents: N = 3, avgdl = (3 + 2 + 4) / 3 = 3.
     *   A#0 "a a b"   |d| = 3 → k1 * (1 - b + b * 3/3) = 1.5
     *   A#1 "a c"     |d| = 2 → k1 * (1 - b + b * 2/3) = 1.125
     *   B#0 "b c c d" |d| = 4 → k1 * (1 - b + b * 4/3) = 1.875
     * idf: a, b, c are in 2 chunks → ln(1 + 1.5 / 2.5) = ln(1.6); d is in 1 → ln(1 + 2.5 / 1.5) = ln(8 / 3).
     */
    const IDF_TWO = Math.log(1.6);
    const IDF_ONE = Math.log(8 / 3);

    function example(): TextIndex {
      const index = openIndex();
      index.add(HASH_A, chunksOf('a a b', 'a c'));
      index.add(HASH_B, chunksOf('b c c d'));
      return index;
    }

    it('F-002/AC-18 1 語の点が、手計算の値と一致する(N と avgdl はチャンクで数える)', () => {
      const index = example();

      const a = index.search('a');
      expect(keys(a)).toEqual([`${HASH_A}#0`, `${HASH_A}#1`]);
      expectScore(scoreOf(a, HASH_A, 0), (IDF_TWO * 2) / (2 + 1.5));
      expectScore(scoreOf(a, HASH_A, 1), (IDF_TWO * 1) / (1 + 1.125));

      const d = index.search('d');
      expect(keys(d)).toEqual([`${HASH_B}#0`]);
      expectScore(scoreOf(d, HASH_B), (IDF_ONE * 1) / (1 + 1.875));
    });

    it('F-002/AC-18 複数の語の点は、語ごとの点の和', () => {
      const hits = example().search('a b d');

      expect(hits).toHaveLength(3);
      expectScore(scoreOf(hits, HASH_A, 0), (IDF_TWO * 2) / 3.5 + (IDF_TWO * 1) / 2.5);
      expectScore(scoreOf(hits, HASH_A, 1), (IDF_TWO * 1) / 2.125);
      expectScore(scoreOf(hits, HASH_B, 0), (IDF_TWO * 1) / 2.875 + (IDF_ONE * 1) / 2.875);
    });

    it('F-002/AC-18 同じ語を 2 回含む検索語は、2 回分を足す', () => {
      const hits = example().search('c c');

      expect(hits).toHaveLength(2);
      expectScore(scoreOf(hits, HASH_A, 1), 2 * ((IDF_TWO * 1) / 2.125));
      expectScore(scoreOf(hits, HASH_B, 0), 2 * ((IDF_TWO * 2) / 3.875));
    });
  });

  describe('[8] 置き換えと削除', () => {
    it('F-002/AC-18 同じ contentHash を add すると丸ごと置き換わり、点もはじめから新しい内容だけの場合と同じ', () => {
      const replaced = openIndex(spaceTokenizer(), 'replaced');
      replaced.add(HASH_A, chunksOf('old x', 'old old y', 'old z'));
      replaced.add(HASH_B, chunksOf('x y z'));
      replaced.add(HASH_A, chunksOf('new x'));

      const fresh = openIndex(spaceTokenizer(), 'fresh');
      fresh.add(HASH_A, chunksOf('new x'));
      fresh.add(HASH_B, chunksOf('x y z'));

      expect(replaced.search('old')).toEqual([]);
      expect(keys(replaced.search('new'))).toEqual([`${HASH_A}#0`]);
      expect(keys(replaced.search('y'))).toEqual([`${HASH_B}#0`]);
      expectSameHits(replaced.search('x y new'), fresh.search('x y new'));
    });

    it('F-002/AC-18 remove の後は当たらず、ほかの文書の点は、はじめから無かった場合と同じ', () => {
      const removed = openIndex(spaceTokenizer(), 'removed');
      removed.add(HASH_A, chunksOf('x y', 'x x z'));
      removed.add(HASH_B, chunksOf('x gone gone gone gone', 'y gone'));
      removed.add(HASH_C, chunksOf('y y x w'));

      const fresh = openIndex(spaceTokenizer(), 'fresh');
      fresh.add(HASH_A, chunksOf('x y', 'x x z'));
      fresh.add(HASH_C, chunksOf('y y x w'));

      expect(removed.has(HASH_B)).toBe(true);
      expect(removed.remove(HASH_B)).toBe(true);

      expect(removed.has(HASH_B)).toBe(false);
      expect(removed.search('gone')).toEqual([]);
      expect(fresh.search('x y')).toHaveLength(3);
      expectSameHits(removed.search('x y'), fresh.search('x y'));
    });

    it('F-002/AC-18 無い contentHash の remove は false。2 度目の remove も false', () => {
      const index = openIndex();
      index.add(HASH_A, chunksOf('x'));

      expect(index.remove(HASH_B)).toBe(false);
      expect(index.remove(HASH_A)).toBe(true);
      expect(index.remove(HASH_A)).toBe(false);
    });

    it('F-002/AC-18 空のチャンクの配列を add すると、has は true で、当たらない', () => {
      const index = openIndex();
      index.add(HASH_A, chunksOf('x'));
      expect(index.has(HASH_B)).toBe(false);

      index.add(HASH_B, []);
      index.add(HASH_A, []);

      expect(index.has(HASH_A)).toBe(true);
      expect(index.has(HASH_B)).toBe(true);
      expect(index.search('x')).toEqual([]);
    });
  });

  describe('[9] 開き直し', () => {
    it('F-002/AC-18 閉じて開き直しても同じ検索が同じ結果を返し、文書を単語に分け直さない', () => {
      const store = openStore();
      const index = openTextIndex({ ledger: store.ledger, tokenizer: spaceTokenizer() });
      index.add(HASH_C, chunksOf('x y', 'x x z'));
      index.add(HASH_A, chunksOf('x y', 'w'));
      index.add(HASH_B, chunksOf('gone x'));
      index.add(hash(1), []);
      index.remove(HASH_B);
      index.add(HASH_A, chunksOf('x y', 'y y y w'));
      const before = index.search('x y');
      expect(before).toHaveLength(4);
      store.close();

      const tokenizer = spaceTokenizer();
      const reopened = openTextIndex({ ledger: openStore().ledger, tokenizer });
      expect(tokenizer.calls).toEqual([]);

      expect(reopened.search('x y')).toEqual(before);
      expect(new Set(tokenizer.calls)).toEqual(new Set(['x y']));
      expect(reopened.search('gone')).toEqual([]);
      expect([HASH_A, HASH_B, HASH_C, hash(1)].map((value) => reopened.has(value))).toEqual([true, false, true, true]);
    });

    it('F-002/AC-18 開き直した後の add と remove も、はじめから同じ内容だった場合と同じ点になる', () => {
      const store = openStore();
      const index = openTextIndex({ ledger: store.ledger, tokenizer: spaceTokenizer() });
      index.add(HASH_A, chunksOf('x y z'));
      index.add(HASH_B, chunksOf('x gone'));
      store.close();

      const reopened = openIndex();
      expect(reopened.remove(HASH_B)).toBe(true);
      reopened.add(HASH_C, chunksOf('x x'));

      const fresh = openIndex(spaceTokenizer(), 'fresh');
      fresh.add(HASH_A, chunksOf('x y z'));
      fresh.add(HASH_C, chunksOf('x x'));

      expect(fresh.search('x')).toHaveLength(2);
      expectSameHits(reopened.search('x'), fresh.search('x'));
    });

    it('F-002/AC-18 索引は派生物と同じ SQLite のファイルに置き、派生物の読み書きを妨げない', () => {
      const store = openStore();
      const index = openTextIndex({ ledger: store.ledger, tokenizer: spaceTokenizer() });
      store.put({ contentHash: HASH_A, status: 'ok', segments: [{ text: 'x', position: null }], versions: {}, notes: {} });
      index.add(HASH_A, chunksOf('x'));

      expect(store.get(HASH_A)?.segments).toEqual([{ text: 'x', position: null }]);
      expect(keys(index.search('x'))).toEqual([`${HASH_A}#0`]);
      const files = fs.readdirSync(path.join(tempRoot, 'derived'));
      expect(files.filter((name) => !/^derived\.db(-shm|-wal)?$/.test(name))).toEqual([]);
    });
  });

  describe('[10] limit と only', () => {
    /** 25 chunks that all contain "x"; the later the document, the longer the chunk and the lower its score. */
    function many(): TextIndex {
      const index = openIndex();
      for (let number = 0; number < 25; number += 1) index.add(hash(number), chunksOf(`x${' pad'.repeat(number)}`));
      return index;
    }

    it('F-002/AC-18 limit の既定は 20 で、点の高い順の先頭から返す', () => {
      const index = many();

      const all = index.search('x', { limit: 100 });

      expect(all.map((hit) => hit.contentHash)).toEqual(Array.from({ length: 25 }, (_, number) => hash(number)));
      expect(index.search('x')).toEqual(all.slice(0, 20));
      expect(index.search('x', { limit: 3 })).toEqual(all.slice(0, 3));
    });

    it('F-002/AC-18 only に在る contentHash だけを返し、点は絞らないときと同じ', () => {
      const index = many();
      const only = new Set([hash(24), hash(3), hash(11), HASH_A]);

      const all = index.search('x', { limit: 100 });

      // hash(24) is outside of the first 20 of the whole index, so it only comes when `only` is applied before `limit`.
      expect(index.search('x', { only })).toEqual(all.filter((hit) => only.has(hit.contentHash)));
      expect(keys(index.search('x', { only, limit: 2 }))).toEqual([`${hash(3)}#0`, `${hash(11)}#0`]);
    });

    it('F-002/AC-18 only が空の集合なら、何も返さない', () => {
      expect(many().search('x', { only: new Set() })).toEqual([]);
    });

    it.each([[''], ['   '], ['、。!?「」']])('F-002/AC-18 空・記号だけの検索語(%j)は空の配列', (query) => {
      const index = openIndex(kuromoji);
      index.add(HASH_A, chunksOf('「契約」、請求。会議!?'));

      expect(index.search('契約')).toHaveLength(1);
      expect(index.search(query)).toEqual([]);
    });

    it('F-002/AC-18 どのチャンクにも無い語は空の配列', () => {
      expect(many().search('nowhere')).toEqual([]);
    });
  });

  describe('[11] 結果の中身', () => {
    it('F-002/AC-21 検索の結果の text と positions は、add で渡したものと同じ(開き直した後も)', () => {
      const text = ' 甲は、乙と\n契約 を結ぶ。𠮷 "引用" \\ ';
      const positions: Position[] = [
        { kind: 'pdf', page: 3, bbox: [10.5, 20, 30.25, 40] },
        { kind: 'cell', sheet: '見積 1', range: 'B2:C3' },
      ];
      const store = openStore();
      const index = openTextIndex({ ledger: store.ledger, tokenizer: spaceTokenizer() });
      index.add(HASH_A, [
        { ordinal: 0, text: 'other', positions: [] },
        { ordinal: 1, text, positions },
        { ordinal: 2, text: '契約 位置なし', positions: [] },
      ]);

      const expected = new Map([
        [1, { contentHash: HASH_A, text, positions }],
        [2, { contentHash: HASH_A, text: '契約 位置なし', positions: [] }],
      ]);
      const check = (hits: readonly TextHit[]): void => {
        const found = hits.map((hit) => [hit.ordinal, { contentHash: hit.contentHash, text: hit.text, positions: hit.positions }] as const);
        expect(new Map(found)).toEqual(expected);
      };

      check(index.search('契約'));
      store.close();
      check(openIndex().search('契約'));
    });
  });

  describe('[12] 速さ', () => {
    it('F-002/AC-18 2,000 チャンク(1 つ 400 字ほど)の索引で、検索 1 回が 200 ミリ秒以内(5 回の中央値)', () => {
      const words = ['契約', '請求', '会議', '社員', '旅行', '写真', '在庫', '記録', '出張', '経費', '採用', '面接', '製品', '内訳', '更新', '条件'];
      let seed = 1;
      const pick = (): string => {
        seed = (seed * 48271) % 2147483647; // minimal standard generator: the same text on every run
        return words[seed % words.length] as string;
      };
      // 7 characters x 57 = 399 characters
      const sentence = (): string => Array.from({ length: 57 }, () => `${pick()}の${pick()}を、`).join('');
      const index = openIndex(kuromoji);
      for (let number = 0; number < 200; number += 1) {
        index.add(hash(number), chunksOf(...Array.from({ length: 10 }, sentence)));
      }

      const times: number[] = [];
      for (const query of ['契約の条件', '請求の内訳', '会議の記録', '出張の経費', '社員旅行の写真']) {
        const start = performance.now();
        const hits = index.search(query);
        times.push(performance.now() - start);
        expect(hits).toHaveLength(20);
      }

      const median = [...times].sort((a, b) => a - b)[2] as number;
      expect(median, `times: ${times.map((time) => time.toFixed(1)).join(', ')} ms`).toBeLessThanOrEqual(200);
    }, 180_000);
  });
});
