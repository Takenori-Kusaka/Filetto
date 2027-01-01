// 検索の抜粋の中の、一致した言葉の切り分け(F-007 基準 15)。ブラウザを使わない。
import { describe, expect, it } from 'vitest';
import { cutAtWords } from '../../web/src/highlight.js';

/** The text with the words in brackets */
const marked = (text: string, query: string): string => cutAtWords(text, query).map((part) => (part.isWord ? `[${part.text}]` : part.text)).join('');

describe('cutAtWords', () => {
  it.each([
    ['言葉が 1 つ', '契約書の控え', '契約', '[契約]書の控え'],
    ['同じ言葉が何度も在る', 'apple and apple', 'apple', '[apple] and [apple]'],
    ['2 つの言葉', 'apple pie with apple', 'apple pie', '[apple] [pie] with [apple]'],
    ['隣り合う言葉は 1 つの切れになる', '東京大阪', '東京 大阪', '[東京大阪]'],
    ['大文字の文を小文字で探す', 'The APPLE Pie', 'apple', 'The [APPLE] Pie'],
    ['小文字の文を大文字で探す', 'an apple', 'APPLE', 'an [apple]'],
    ['全角の文を半角で探す', 'ＡＰＰＬＥ と １２３', 'apple 123', '[ＡＰＰＬＥ] と [１２３]'],
    ['半角の文を全角で探す', 'apple 123', 'ＡＰＰＬＥ １２３', '[apple] [123]'],
    ['半角のカタカナの文を全角で探す', 'ｶﾒﾗの説明', 'カメラ', '[ｶﾒﾗ]の説明'],
    ['濁点の付いた半角のカタカナの文を全角で探す', '売上ﾃﾞｰﾀの表', 'データ', '売上[ﾃﾞｰﾀ]の表'],
    ['濁点の付いた半角のカタカナで、全角の文を探す', '売上データの表', 'ﾃﾞｰﾀ', '売上[データ]の表'],
    ['揃えると字数が増える字の後でも、位置がずれない', '㍿と apple です', 'apple', '㍿と [apple] です'],
    ['絵文字の後でも、位置がずれない', '🍎👨‍👩‍👧 apple 🍎', 'apple', '🍎👨‍👩‍👧 [apple] 🍎'],
    ['サロゲートペアの漢字を途中で切らない', '𠮷野家の野', '野', '𠮷[野]家の[野]'],
    ['文の端', 'apple', 'apple', '[apple]'],
    ['助詞は強調しない', '会社の契約の控え', '会社の契約', '[会社]の[契約]の控え'],
    ['ひらがな 2 字の名詞も強調する', 'きのう、すしを食べた', 'すし', 'きのう、[すし]を食べた'],
    ['正規表現の記号は、ただの字として扱う', 'a.c abc (x)', 'a.c (x)', '[a.c] abc ([x])'],
  ])('F-007/AC-15 %s', (_what, text, query, expected) => {
    expect(marked(text, query)).toBe(expected);
  });

  it.each([
    ['一致する言葉が無い', 'apple pie', 'orange'],
    ['検索語が記号だけ', 'apple (pie)', '()'],
    ['検索語が空', 'apple', ''],
  ])('F-007/AC-15 %s なら、どこも強調しない', (_what, text, query) => {
    expect(cutAtWords(text, query)).toEqual([{ text, isWord: false }]);
  });

  it('F-007/AC-15 文が空なら、切れは無い', () => {
    expect(cutAtWords('', 'apple')).toEqual([]);
  });

  it.each(['ＡＰＰＬＥ apple ｶﾞｷﾞ ガギ', '㍿㌔ 株式会社 キロ', '🍎👨‍👩‍👧𠮷野家', 'か\u3099くせい e\u0301te\u0301', '一行目\n\t二行目  空白', 'İstanbul ß ﬁn'])(
    'F-007/AC-15 切れを繋ぐと元の文(%j)に戻り、強調の在る切れと無い切れが交互に並ぶ',
    (text) => {
      for (const query of ['apple', 'ガギ', '株式会社 キロ', '野家', 'がくせい', 'i fin 二行目', text]) {
        const parts = cutAtWords(text, query);
        expect(parts.map((part) => part.text).join(''), query).toBe(text);
        expect(parts.every((part, index) => part.text !== '' && part.isWord !== parts[index + 1]?.isWord), query).toBe(true);
      }
    },
  );
});
