import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDerivedStore } from '../../src/derived/index.js';
import type { DerivedStore } from '../../src/derived/index.js';
import { openTextIndex, openTokenizer } from '../../src/index/index.js';
import type { SharedTextIndex, Tokenizer } from '../../src/index/index.js';

const PERMIT = '高知県知事許可';
const hashOf = (letter: string): string => letter.repeat(64);

/** Finds no words, so withAllWords is always empty and withSamePhrase shows every chunk with the characters. */
const NO_WORDS: Tokenizer = { versions: { tokenizer: 'none 1' }, tokens: () => [] };

describe('文字の並びの索引(withSamePhrase)', () => {
  let kuromoji: Tokenizer;
  let root: string;
  let opened: DerivedStore[];

  beforeAll(async () => {
    kuromoji = await openTokenizer();
  }, 60_000);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-phrase-index-'));
    opened = [];
  });

  afterEach(() => {
    for (const store of opened) store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** Every call opens the same file with its own connection. */
  function openStore(): DerivedStore {
    const store = openDerivedStore({ derivedPath: path.join(root, 'derived') });
    opened.push(store);
    return store;
  }

  function closeStore(store: DerivedStore): void {
    opened.splice(opened.indexOf(store), 1);
    store.close();
  }

  const openIndex = (tokenizer: Tokenizer = kuromoji, store = openStore()): SharedTextIndex => openTextIndex({ ledger: store.ledger, tokenizer });

  const put = (index: SharedTextIndex, letter: string, ...chunks: string[]): void =>
    index.add(hashOf(letter), chunks.map((text, ordinal) => ({ ordinal, text, positions: [] })));

  /** Not made unique: a chunk that is returned twice must be seen. */
  const phrase = (index: SharedTextIndex, query: string, only?: ReadonlySet<string>): string[] =>
    index.withSamePhrase(query, only).map((hit) => `${hit.contentHash.slice(0, 1)}${hit.ordinal}`).sort();

  const words = (index: SharedTextIndex, query: string): string[] => [...index.withAllWords(query)];

  /** Puts the ledger back to the state of the version without the phrase index. */
  function toOldVersion(store: DerivedStore): void {
    store.ledger.run('DROP TABLE phrases');
    store.ledger.run('DROP TABLE phrase_chunks');
    expect(store.ledger.run("UPDATE ledger_migrations SET applied = 3 WHERE component = 'text-index'").changes).toBe(1);
  }

  describe('前の版の台帳', () => {
    /** Writes the documents, goes back to the old version and closes the file. */
    function writeOld(write: (index: SharedTextIndex) => void): void {
      const store = openStore();
      write(openIndex(kuromoji, store));
      toOldVersion(store);
      closeStore(store);
    }

    it('F-007/AC-10 開くだけで、既にあるすべてのチャンクが見つかる', () => {
      writeOld((index) => {
        put(index, 'a', PERMIT, '請求の金額', `番号と${PERMIT}`);
        put(index, 'b', '東京都の統計');
      });
      const index = openIndex();

      expect(words(index, '高知県')).toEqual([]);
      expect(phrase(index, '高知県')).toEqual(['a0', 'a2']);
      expect(phrase(index, '京都')).toEqual(['b0']);
      expect(phrase(index, '高知県', new Set([hashOf('b')]))).toEqual([]);
      expect(phrase(index, '大阪府')).toEqual([]);
    });

    it('F-007/AC-10 チャンクが多くても、すべて見つかる', () => {
      const count = 2500;
      writeOld((index) => put(index, 'a', ...Array.from({ length: count }, () => PERMIT)));

      expect(new Set(phrase(openIndex(), '高知県')).size).toBe(count);
    });

    it('F-007/AC-10 続けて何度開いても、重複しない', () => {
      writeOld((index) => put(index, 'a', PERMIT));
      for (let time = 0; time < 3; time += 1) {
        const store = openStore();
        expect(phrase(openIndex(kuromoji, store), '高知県')).toEqual(['a0']);
        closeStore(store);
      }
    });

    it('F-007/AC-10 移した後の remove と、add のし直しと、新しい add が反映される', () => {
      writeOld((index) => {
        for (const letter of ['a', 'b', 'c']) put(index, letter, PERMIT);
      });
      const index = openIndex();
      expect(index.remove(hashOf('a'))).toBe(true);
      put(index, 'b', '東京都の統計');
      put(index, 'd', PERMIT);

      for (const current of [index, openIndex()]) {
        expect(phrase(current, '高知県')).toEqual(['c0', 'd0']);
        expect(phrase(current, '京都')).toEqual(['b0']);
      }
    });

    it('F-007/AC-10 空の台帳でも開けて、加えたものが見つかる', () => {
      writeOld(() => undefined);
      const index = openIndex();
      expect(phrase(index, '高知県')).toEqual([]);
      put(index, 'a', PERMIT);

      expect(phrase(index, '高知県')).toEqual(['a0']);
    });
  });

  describe('開き直し', () => {
    it('F-007/AC-10 何度開いても、結果が重複せず、変わらない', () => {
      const first = openStore();
      const index = openIndex(kuromoji, first);
      put(index, 'a', PERMIT, PERMIT);
      put(index, 'b', '東京都の統計');
      closeStore(first);

      for (let time = 0; time < 3; time += 1) {
        const store = openStore();
        const again = openIndex(kuromoji, store);
        expect(phrase(again, '高知県')).toEqual(['a0', 'a1']);
        expect(phrase(again, '京都')).toEqual(['b0']);
        closeStore(store);
      }
    });

    it('F-007/AC-10 開き直した後に消した内容と、置き換える前の本文は見つからない', () => {
      const first = openStore();
      const before = openIndex(kuromoji, first);
      put(before, 'a', PERMIT);
      put(before, 'b', PERMIT, PERMIT);
      put(before, 'c', PERMIT);
      closeStore(first);

      const index = openIndex();
      expect(index.remove(hashOf('a'))).toBe(true);
      put(index, 'b', '東京都の統計');

      for (const current of [index, openIndex()]) {
        expect(phrase(current, '高知県')).toEqual(['c0']);
        expect(phrase(current, '京都')).toEqual(['b0']);
      }
    });

    it('F-007/AC-10 消した内容を加え直すと、1 回だけ見つかる', () => {
      const index = openIndex();
      for (let time = 0; time < 3; time += 1) {
        put(index, 'a', PERMIT);
        put(index, 'a', PERMIT);
        expect(phrase(index, '高知県')).toEqual(['a0']);
        expect(index.remove(hashOf('a'))).toBe(true);
        expect(phrase(index, '高知県')).toEqual([]);
      }
    });
  });

  it('F-007/AC-10 同じファイルを使うもう片方の add・置き換え・remove が、sync() の後に反映される', () => {
    const one = openIndex();
    const other = openIndex();

    put(one, 'a', PERMIT);
    other.sync();
    expect(phrase(other, '高知県')).toEqual(['a0']);

    put(other, 'b', PERMIT, '請求');
    one.sync();
    expect(phrase(one, '高知県')).toEqual(['a0', 'b0']);

    put(one, 'a', '東京都の統計');
    other.sync();
    expect(phrase(other, '高知県')).toEqual(['b0']);
    expect(phrase(other, '京都')).toEqual(['a0']);

    expect(other.remove(hashOf('b'))).toBe(true);
    one.sync();
    expect(phrase(one, '高知県')).toEqual([]);
    expect(phrase(one, '京都')).toEqual(['a0']);
  });

  // The writes of FTS5 may leave a last rowid that does not fit in a number
  it('F-007/AC-10 2 つの索引から add と remove を 1,000 回繰り返しても、例外が出ず、入っている内容と一致する', () => {
    const indexes = [openIndex(NO_WORDS), openIndex(NO_WORDS)] as const;
    const letters = [...'0123456789ab'];
    const bodies = [PERMIT, '東京都の統計', '達成率50%', '直ちに再度の入札を行う', '𠮷野家の請求', '高知、県知事'];
    const expected = new Map<string, readonly string[]>();
    // mulberry32 with a fixed seed: the same steps every time
    let state = 20270102;
    const below = (limit: number): number => {
      state = (state + 0x6d2b79f5) | 0;
      let mixed = Math.imul(state ^ (state >>> 15), state | 1);
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
      return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
    };

    for (let step = 0; step < 1000; step += 1) {
      const index = indexes[step % 2 === 0 ? 0 : 1];
      const letter = letters[below(letters.length)] as string;
      index.sync();
      if (below(2) === 0) {
        expect(index.remove(hashOf(letter)), `step ${step}`).toBe(expected.delete(letter));
      } else {
        const chunks = Array.from({ length: 1 + below(3) }, () => bodies[below(bodies.length)] as string);
        put(index, letter, ...chunks);
        expected.set(letter, chunks);
      }
    }

    expect(expected.size).toBeGreaterThan(0);
    expect(expected.size).toBeLessThan(letters.length);
    for (const index of indexes) {
      index.sync();
      expect(letters.filter((letter) => index.has(hashOf(letter)))).toEqual(letters.filter((letter) => expected.has(letter)));
      for (const query of ['高知県', '京都', '50%', '再度', '𠮷野家', '知、県', '大阪府']) {
        const found = [...expected].flatMap(([letter, chunks]) => chunks.flatMap((text, ordinal) => (text.includes(query) ? [`${letter}${ordinal}`] : [])));
        expect(phrase(index, query), query).toEqual(found.sort());
      }
    }
  }, 30_000);

  it.each([
    ['再度', '直ちに再度の入札を行う'],
    ['直ちに', '直ちに再度の入札を行う'],
    ['再度の入札', '直ちに再度の入札を行う'],
  ])('F-007/AC-10 索引に入らない品詞で始まる語も見つかる(%s)', (query, body) => {
    const index = openIndex();
    put(index, 'a', body);
    put(index, 'b', '請求の金額');
    // The premise: the first word is not indexed
    expect(kuromoji.tokens(body)).not.toContain(query.slice(0, 2));
    if (query === '再度') expect(words(index, query)).toEqual([]);

    // A query that also has indexed words may be found by them instead
    expect([...new Set([...words(index, query).map((key) => `${key.slice(0, 1)}${key.split(':')[1]}`), ...phrase(index, query)])]).toEqual(['a0']);
  });

  describe('記号', () => {
    it('F-007/AC-10 「%」で「達成率50%」が見つかる', () => {
      const index = openIndex();
      put(index, 'a', '達成率50%');
      put(index, 'b', '達成率50');
      expect(words(index, '%')).toEqual([]);

      expect(phrase(index, '%')).toEqual(['a0']);
      // The word 50 is in both, and what the words find is left out
      expect(words(index, '50%')).toEqual([`${hashOf('a')}:0`, `${hashOf('b')}:0`]);
      expect(phrase(index, '50%')).toEqual([]);

      const characters = openIndex(NO_WORDS);
      put(characters, 'a', '達成率50%');
      put(characters, 'b', '達成率50');
      expect(phrase(characters, '50%')).toEqual(['a0']);
    });

    it.each(['高知・愛媛', '高知、愛媛', '高知愛媛', '高知-愛媛', '高知/愛媛'])('F-007/AC-10 「%s」は、同じ記号の本文にだけ当たる', (query) => {
      const bodies = ['高知・愛媛', '高知、愛媛', '高知愛媛', '高知-愛媛', '高知/愛媛'];
      const index = openIndex(NO_WORDS);
      put(index, 'a', ...bodies);

      expect(phrase(index, query)).toEqual([`a${bodies.indexOf(query)}`]);
    });
  });

  it.each([
    ['𠮷野家', '昼は𠮷野家で食べる', '昼は吉野家で食べる'],
    ['吉野家', '昼は吉野家で食べる', '昼は𠮷野家で食べる'],
    ['𠮷', '𠮷野家', '吉野家'],
    ['𩸽', '𩸽の開き', '𠮷の開き'],
    ['😀', '完了😀です', '完了😁です'],
    ['👍🏽', '了解👍🏽', '了解👍🏿'],
    ['㐂寿', 'お㐂寿の祝い', 'お喜寿の祝い'],
  ])('F-007/AC-10 基本の範囲の外の文字も、同じ文字にだけ当たる(%s)', (query, body, other) => {
    const index = openIndex(NO_WORDS);
    put(index, 'a', body);
    put(index, 'b', other);

    expect(phrase(index, query)).toEqual(['a0']);
  });

  describe('FTS の構文に見える文字', () => {
    it.each(['"', '""', "'", '*', '(', ')', '()', ':', '^', '-', '+', '{', '}', ',', '.', ';', '\\'])('F-007/AC-10 記号 %j は、その文字を含む本文にだけ当たる', (query) => {
      const index = openIndex(NO_WORDS);
      put(index, 'a', `契約${query}請求`, '契約請求');

      expect(phrase(index, query)).toEqual(['a0']);
      expect(phrase(index, `約${query}請`)).toEqual(['a0']);
    });

    it.each(['AND', 'OR', 'NOT', 'NEAR'])('F-007/AC-10 %s は、その語を含む本文にだけ当たる', (query) => {
      const index = openIndex(NO_WORDS);
      put(index, 'a', `契約${query}請求`, '契約請求', '契約 請求');

      expect(phrase(index, query)).toEqual(['a0']);
      expect(phrase(index, `契約 ${query} 請求`)).toEqual(['a0']);
    });

    it.each(['契約*', '"契約"', '契約 OR 会議', 'NOT 契約', '(契約)', 'text:契約', '^契約', '-契約', 'NEAR(契約 請求, 5)', '"契約', '契約" OR "請求', 'AND', '契約 AND', ') OR ('])(
      'F-007/AC-10 %j は構文として働かず、例外にもならない',
      (query) => {
        for (const [letter, tokenizer] of [['a', NO_WORDS], ['b', kuromoji]] as const) {
          const index = openIndex(tokenizer);
          put(index, letter, '契約と請求');
          expect(phrase(index, query)).toEqual([]);
          expect(phrase(index, query, new Set([hashOf(letter)]))).toEqual([]);
          index.remove(hashOf(letter));
        }
      },
    );
  });
});
