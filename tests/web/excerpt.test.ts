// 検索の結果の一覧で見せる文章の、始まりの決め方(F-007 基準 15)。ブラウザを使わない。
import { describe, expect, it } from 'vitest';
import { excerptOf } from '../../web/src/highlight.js';

/** The word must begin and end within this many characters */
const HEAD = 60;
const filler = (length: number): string => 'あいうえお'.repeat(Math.ceil(length / 5)).slice(0, length);
const TAIL = `の後に続く文章${filler(200)}。`;

/** The excerpt is `…` and an end part of the text, and `word` (as it is written in the text) is in its head */
function expectCut(text: string, query: string, word: string): void {
  const excerpt = excerptOf(text, query);
  expect(excerpt.startsWith('…'), excerpt).toBe(true);
  expect(excerpt.length, excerpt).toBeLessThan(text.length);
  expect(text.endsWith(excerpt.slice(1)), excerpt).toBe(true);
  expect(excerpt.slice(0, HEAD), excerpt).toContain(word);
}

describe('excerptOf: 文章をそのまま返す', () => {
  it.each([
    ['検索語が先頭に在る', `契約保証金${TAIL}`, '契約保証金'],
    ['検索語が 60 字目で始まる', `${filler(59)}契約保証金${TAIL}`, '契約保証金'],
    ['検索語が手前にも後ろにも在る', `${filler(20)}契約保証金${filler(200)}契約保証金${TAIL}`, '契約保証金'],
    ['手前に在る検索語が全角で、後ろに半角でも在る', `${filler(20)}ＡＰＰＬＥ${filler(200)}apple${TAIL}`, 'apple'],
    ['揃えると字数が増える字が手前に在っても、元の文章の字数で数える', `${'㍿'.repeat(30)}契約保証金${TAIL}`, '契約保証金'],
    ['そのままは無く、分けた言葉が手前に在る', `${filler(20)}保証金${filler(200)}契約${TAIL}`, '契約 保証金'],
    ['どの言葉も無い', `${filler(300)}${TAIL}`, '契約保証金'],
    ['検索語が空', `${filler(300)}${TAIL}`, ''],
    ['検索語が空白だけ', `${filler(100)} ${filler(100)}\u3000${TAIL}`, ' \u3000\t'],
    ['検索語が記号だけで、文章に無い', `${filler(300)}${TAIL}`, '()'],
    ['文章が空', '', '契約保証金'],
    ['文章も検索語も空', '', ''],
  ])('F-007/AC-15 %s', (_what, text, query) => {
    expect(excerptOf(text, query)).toBe(text);
  });
});

describe('excerptOf: 先頭を省く', () => {
  it.each([
    ['検索語が後ろに初めて出る', `${filler(300)}契約保証金${TAIL}`, '契約保証金', '契約保証金'],
    ['検索語が 60 字を少し過ぎて始まる', `${filler(65)}契約保証金${TAIL}`, '契約保証金', '契約保証金'],
    ['検索語が文章の終わりに在る', `${filler(300)}契約保証金`, '契約保証金', '契約保証金'],
    ['手前に言葉の一部が何度も在る', `${'契約の条件と保証の範囲。'.repeat(25)}契約保証金${TAIL}`, '契約保証金', '契約保証金'],
    ['空白を含む検索語がそのまま在り、手前に言葉の一部が在る', `apple と pie ${filler(200)} apple pie ${TAIL}`, 'apple pie', 'apple pie'],
    ['小文字で、大文字の文章を探す', `${filler(200)}APPLE${TAIL}`, 'apple', 'APPLE'],
    ['大文字で、小文字の文章を探す', `${filler(200)}apple${TAIL}`, 'APPLE', 'apple'],
    ['半角で、全角の文章を探す', `${filler(200)}Ａｐｐｌｅ１２${TAIL}`, 'apple12', 'Ａｐｐｌｅ１２'],
    ['全角で、半角の文章を探す', `${filler(200)}apple12${TAIL}`, 'ＡＰＰＬＥ１２', 'apple12'],
    ['全角のカタカナで、半角の文章を探す', `${filler(200)}ﾃﾞｰﾀ${TAIL}`, 'データ', 'ﾃﾞｰﾀ'],
    ['半角のカタカナで、全角の文章を探す', `${filler(200)}データ${TAIL}`, 'ﾃﾞｰﾀ', 'データ'],
    ['揃えると字数が増える字の後でも、位置がずれない', `${'㍿'.repeat(200)}契約保証金${TAIL}`, '契約保証金', '契約保証金'],
    ['検索語の前後に空白が在る', `${filler(200)}契約${TAIL}`, ' 契約\u3000', '契約'],
    ['正規表現の記号は、ただの字として扱う', `abc ${filler(200)} a.c ${TAIL}`, 'a.c', 'a.c'],
  ])('F-007/AC-15 %s', (_what, text, query, word) => {
    expectCut(text, query, word);
  });

  it.each([
    ['検索語の順', '契約', '保証金'],
    ['検索語と逆の順', '保証金', '契約'],
  ])('F-007/AC-15 検索語がそのまま無ければ、分けた言葉のうち最初に出るものが、先頭の 60 字以内に入る(%s)', (_what, first, second) => {
    expectCut(`${filler(200)}${first}${filler(200)}${second}${TAIL}`, '契約 保証金', first);
  });

  it('F-007/AC-15 分けた言葉の片方だけが文章に在れば、それが先頭の 60 字以内に入る', () => {
    expectCut(`${filler(200)}保証金${TAIL}`, '契約 保証金', '保証金');
  });
});

describe('excerptOf: 1 つに見える字の途中で切らない', () => {
  const boundaries = (text: string): number[] => [...new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(text)].map(({ index }) => index);

  it.each([
    ['サロゲートペアの絵文字', '🍎'],
    ['繋いだ絵文字', '👨‍👩‍👧'],
    ['肌の色の付いた絵文字', '👍🏽'],
    ['濁点の分かれた半角カナ', 'ﾃﾞ'],
  ])('F-007/AC-15 %s', (_what, unit) => {
    // The plain characters in front of the word move the place of the cut through the unit
    for (let shift = 0; shift <= 12; shift += 1) {
      const text = `${unit.repeat(150)}${filler(shift)}契約保証金${TAIL}`;
      const excerpt = excerptOf(text, '契約保証金');
      const rest = excerpt.slice(1);
      expect(excerpt.startsWith('…'), `${shift}: ${excerpt}`).toBe(true);
      expect(text.endsWith(rest), `${shift}: ${excerpt}`).toBe(true);
      expect(boundaries(text), `${shift}: ${excerpt}`).toContain(text.length - rest.length);
      // Counted as a person sees them, because the unit is more than one code
      const at = excerpt.indexOf('契約保証金');
      expect(at, `${shift}: ${excerpt}`).toBeGreaterThan(0);
      expect(boundaries(excerpt.slice(0, at)).length + '契約保証金'.length, `${shift}: ${excerpt}`).toBeLessThanOrEqual(HEAD);
    }
  });
});
