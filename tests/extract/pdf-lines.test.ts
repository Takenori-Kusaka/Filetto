import { describe, expect, it } from 'vitest';
import { pdfLines, type PdfLine } from '../../src/extract/pdf-lines.js';
import type { RawBlock, RawPdfPage } from '../../src/extract/protocol.js';

type Item = RawPdfPage['items'][number];
type Box = readonly [number, number, number, number];

/** 横書きのかたまり。1 字の幅も、行の高さも 10 */
const item = (text: string, x: number, y: number): Item => ({ text, box: [x, y, x + text.length * 10, y + 10] });
const boxed = (text: string, box: Box): Item => ({ text, box });
const page = (number: number, ...items: readonly Item[]): RawPdfPage => ({ page: number, items });
const block = (text: string, options: Partial<RawBlock> = {}): RawBlock => ({
  text,
  page: 1,
  box: null,
  table: false,
  ...options,
});

/** 行の端の空白は約束に無いので、比べる前に除く */
const trimmed = (lines: readonly PdfLine[]): PdfLine[] => lines.map((line) => ({ ...line, text: line.text.trim() }));
const texts = (lines: readonly PdfLine[]): string[] => lines.map((line) => line.text.trim());
const boxes = (lines: readonly PdfLine[]): unknown[] => lines.map((line) => line.box);

describe('PDF の段落を行へ分け、箱を付ける(pdfLines)', () => {
  describe('行に分ける', () => {
    it('F-002/AC-29 改行を持たない段落は、かたまりの高さが次の行へ移った所で分け、2 行目以降を続きとする', () => {
      const lines = pdfLines(
        [block('alpha beta gamma')],
        [page(1, item('alpha', 100, 700), item('beta', 100, 680), item('gamma', 100, 660))],
      );

      expect(trimmed(lines)).toEqual([
        { text: 'alpha', page: 1, box: [100, 700, 150, 710], continues: false },
        { text: 'beta', page: 1, box: [100, 680, 140, 690], continues: true },
        { text: 'gamma', page: 1, box: [100, 660, 150, 670], continues: true },
      ]);
    });

    it('F-002/AC-29 改行を持つ段落は、改行で分ける', () => {
      const lines = pdfLines(
        [block('alpha\nbeta')],
        [page(1, item('alpha', 100, 700), item('beta', 100, 680))],
      );

      expect(trimmed(lines)).toEqual([
        { text: 'alpha', page: 1, box: [100, 700, 150, 710], continues: false },
        { text: 'beta', page: 1, box: [100, 680, 140, 690], continues: true },
      ]);
    });

    it('F-002/AC-29 改行を持つ段落の 1 行の中でも、かたまりの高さが移れば分ける', () => {
      const lines = pdfLines(
        [block('alpha beta\ngamma')],
        [page(1, item('alpha', 100, 700), item('beta', 100, 680), item('gamma', 100, 660))],
      );

      expect(texts(lines)).toEqual(['alpha', 'beta', 'gamma']);
      expect(lines.map((line) => line.continues)).toEqual([false, true, true]);
    });

    it('F-002/AC-29 続きの印は段落ごとで、次の段落の 1 行目には付かない', () => {
      const lines = pdfLines(
        [block('alpha beta'), block('gamma delta')],
        [
          page(
            1,
            item('alpha', 100, 700),
            item('beta', 100, 680),
            item('gamma', 100, 600),
            item('delta', 100, 580),
          ),
        ],
      );

      expect(texts(lines)).toEqual(['alpha', 'beta', 'gamma', 'delta']);
      expect(lines.map((line) => line.continues)).toEqual([false, true, false, true]);
    });

    it('F-002/AC-29 表の行は 1 行ずつに分け、続きとしない', () => {
      const lines = pdfLines(
        [block('alpha\nbeta\ngamma', { table: true })],
        [page(1, item('alpha', 100, 700), item('beta', 100, 680), item('gamma', 100, 660))],
      );

      expect(texts(lines)).toEqual(['alpha', 'beta', 'gamma']);
      expect(lines.map((line) => line.continues)).toEqual([false, false, false]);
    });

    it('F-002/AC-29 段落とかたまりの空白の入り方が違っても、照らし合わせる', () => {
      const lines = pdfLines([block('alpha beta gamma')], [page(1, item('al pha', 100, 700), item('betagamma', 170, 700))]);

      expect(trimmed(lines)).toEqual([
        { text: 'alpha beta gamma', page: 1, box: [100, 700, 260, 710], continues: false },
      ]);
    });

    it('F-002/AC-30 段落は、自分のページのかたまりとだけ照らし合わせる', () => {
      const lines = pdfLines(
        [block('signature', { page: 2 }), block('signature', { page: 1 })],
        [page(1, item('signature', 100, 700)), page(2, item('signature', 300, 200))],
      );

      expect(lines.map(({ page: number, box }) => [number, box])).toEqual([
        [2, [300, 200, 390, 210]],
        [1, [100, 700, 190, 710]],
      ]);
    });
  });

  describe('行の箱', () => {
    it('F-002/AC-30 かたまりの一部だけが行に当たるとき、字数の割合で切る', () => {
      const lines = pdfLines([block('abcde\nfghij')], [page(1, item('abcdefghij', 100, 700))]);

      expect(texts(lines)).toEqual(['abcde', 'fghij']);
      expect(boxes(lines)).toEqual([
        [100, 700, 150, 710],
        [150, 700, 200, 710],
      ]);
    });

    it('F-002/AC-30 かたまりの途中の字だけが行に当たるときも、両端を字数の割合で切る', () => {
      const lines = pdfLines([block('defg')], [page(1, item('abcdefghij', 100, 700))]);

      expect(boxes(lines)).toEqual([[130, 700, 170, 710]]);
    });

    it('F-002/AC-30 複数のかたまりに渡る行は、全部を囲む', () => {
      const lines = pdfLines(
        [block('alpha beta gamma')],
        [
          page(
            1,
            boxed('alpha', [100, 700, 150, 710]),
            boxed('beta', [160, 698, 200, 709]),
            boxed('gamma', [210, 701, 260, 713]),
          ),
        ],
      );

      expect(texts(lines)).toEqual(['alpha beta gamma']);
      expect(boxes(lines)).toEqual([[100, 698, 260, 713]]);
    });

    it('F-002/AC-30 同じ文字列の行が 2 か所に在るとき、先の段落が先のかたまりを、次の段落が残りを取る', () => {
      const lines = pdfLines(
        [block('signature'), block('signature')],
        [page(1, item('signature', 100, 700), item('signature', 300, 500))],
      );

      expect(boxes(lines)).toEqual([
        [100, 700, 190, 710],
        [300, 500, 390, 510],
      ]);
    });

    it('F-002/AC-30 短い断片が離れた場所の同じ字に当たっても、行の箱は広がらない', () => {
      const lines = pdfLines([block('abcdefgh12')], [page(1, item('abcdefgh', 100, 700), item('12', 400, 100))]);

      expect(texts(lines)).toEqual(['abcdefgh12']);
      expect(boxes(lines)).toEqual([[100, 700, 180, 710]]);
    });

    it.each([
      ['行の途中の字', 'abcdefgh12ijklmnop', item('ijklmnop', 200, 700), [100, 700, 280, 710]],
      ['改行の前の字', 'abcdefgh12\nijklmnop', item('ijklmnop', 100, 680), [100, 700, 180, 710]],
    ] as const)(
      'F-002/AC-30 %sが、後に在る離れたかたまりの同じ字に当たっても、行の箱は広がらない',
      (_label, text, next, box) => {
        const lines = pdfLines([block(text)], [page(1, item('abcdefgh', 100, 700), next, item('12', 400, 100))]);

        expect(texts(lines)).toEqual(text.split('\n'));
        expect(lines[0]?.box).toEqual(box);
      },
    );

    it('F-002/AC-30 同じ行に並ぶ短い断片は、行の箱に含む', () => {
      const lines = pdfLines([block('abcdefgh12')], [page(1, item('abcdefgh', 100, 700), item('12', 185, 700))]);

      expect(texts(lines)).toEqual(['abcdefgh12']);
      expect(boxes(lines)).toEqual([[100, 700, 205, 710]]);
    });
  });

  describe('縦書き', () => {
    // 右の列が 2 つのかたまり、左の列が 1 つのかたまり。
    const columns = page(
      1,
      boxed('縦書きの', [300, 660, 310, 700]),
      boxed('契約書', [300, 620, 310, 650]),
      boxed('次の列の文', [280, 650, 290, 700]),
    );

    it('F-002/AC-30 幅の重なるかたまりを同じ列(行)とみなし、隣の列は別の行にする', () => {
      const lines = pdfLines([block('縦書きの契約書次の列の文')], [columns]);

      expect(trimmed(lines)).toEqual([
        { text: '縦書きの契約書', page: 1, box: [300, 620, 310, 700], continues: false },
        { text: '次の列の文', page: 1, box: [280, 650, 290, 700], continues: true },
      ]);
    });

    it('F-002/AC-30 幅より高さの大きい 1 字のかたまりは、縦書きとみなさず、同じ高さなら同じ行にする', () => {
      const narrow = [...'illicit'].map((letter, i) => boxed(letter, [100 + i * 4, 700, 103 + i * 4, 710]));

      const lines = pdfLines([block('illicit')], [page(1, ...narrow)]);

      expect(texts(lines)).toEqual(['illicit']);
      expect(boxes(lines)).toEqual([[100, 700, 127, 710]]);
    });
  });

  describe('一致の割合', () => {
    it('F-002/AC-32 一致した文字がちょうど半分なら、箱が付く', () => {
      const lines = pdfLines([block('abcdefgh')], [page(1, item('abcd', 100, 700))]);

      expect(lines).toEqual([{ text: 'abcdefgh', page: 1, box: [100, 700, 140, 710], continues: false }]);
    });

    it('F-002/AC-32 一致した文字が半分に満たない行は、文字を残して箱を null にする', () => {
      const lines = pdfLines([block('abcdefgh')], [page(1, item('abc', 100, 700))]);

      expect(lines).toEqual([{ text: 'abcdefgh', page: 1, box: null, continues: false }]);
    });

    it('F-002/AC-32 一致しない行だけが null になり、段落の箱で埋めない', () => {
      const lines = pdfLines(
        [block('alpha\nVWXYZ', { box: [90, 670, 400, 720] })],
        [page(1, item('alpha', 100, 700), item('-----', 100, 680))],
      );

      expect(trimmed(lines)).toEqual([
        { text: 'alpha', page: 1, box: [100, 700, 150, 710], continues: false },
        { text: 'VWXYZ', page: 1, box: null, continues: true },
      ]);
    });

    it.each([
      ['全角の段落と半角のかたまり', 'ＡＢＣ１２３', 'ABC123'],
      ['半角の段落と全角のかたまり', 'ABC123', 'ＡＢＣ１２３'],
      ['合字の段落', 'ﬁnance', 'finance'],
      ['合字のかたまり', 'finance', 'ﬁnance'],
      ['1 字が 3 字へ展開される記号', '㈱山田商店', '(株)山田商店'],
    ])('F-002/AC-30 %sは一致とみなし、段落の文字は変えない', (_label, inBlock, inItem) => {
      const lines = pdfLines([block(inBlock)], [page(1, boxed(inItem, [100, 700, 170, 710]))]);

      expect(lines).toEqual([{ text: inBlock, page: 1, box: [100, 700, 170, 710], continues: false }]);
    });
  });

  describe('照らし合わせられない段落', () => {
    const box = [90, 670, 400, 720];
    const text = 'alpha\nbeta';

    it.each([
      ['かたまりの無いページ', 1, [page(1)]],
      ['pages に無いページ', 2, [page(1, item('alpha', 100, 700), item('beta', 100, 680))]],
      ['どの行も一致しないページ', 1, [page(1, item('-----', 100, 700))]],
    ] as ReadonlyArray<readonly [string, number, readonly RawPdfPage[]]>)(
      'F-002/AC-30 %sの段落は、分けずに段落の箱のまま返す',
      (_label, number, pages) => {
        expect(pdfLines([block(text, { page: number, box })], pages)).toEqual([
          { text, page: number, box, continues: false },
        ]);
      },
    );

    it('F-002/AC-32 かたまりの無いページで段落の箱も無ければ、箱は null', () => {
      expect(pdfLines([block(text)], [page(1)])).toEqual([{ text, page: 1, box: null, continues: false }]);
    });

    it('F-002/AC-29 段落が無ければ、空の配列', () => {
      expect(pdfLines([], [page(1, item('alpha', 100, 700))])).toEqual([]);
    });
  });

  describe('1 字ずつの空白', () => {
    /** かたまりの無いページで、文字の変わり方だけを見る */
    const spaced = (...blocks: readonly string[]): string[] =>
      pdfLines(
        blocks.map((text) => block(text)),
        [],
      ).map((line) => line.text);
    const SPACED = 'こ の 要 綱 は 高 知 県 が 定 め る';

    it.each([
      ['平 成 2 5 年', '平成25年'],
      ['型 番 A B 1 2 で す', '型番AB12です'],
      ['デ ー タ の 契 約', 'データの契約'],
      ['第 1 条', '第1条'],
    ])('F-002/AC-7 1 字ずつ区切られた文書の「%s」は「%s」になる', (input, expected) => {
      expect(spaced(SPACED, input)).toEqual(['この要綱は高知県が定める', expected]);
    });

    it('F-002/AC-7 1 字ずつ区切られた文書でも、2 字以上の英単語や数の間の空白は残す', () => {
      expect(spaced(SPACED, '契 約 は Storage Rental で す', '番 号 25 30 の 件')).toEqual([
        'この要綱は高知県が定める',
        '契約はStorage Rentalです',
        '番号25 30の件',
      ]);
    });

    it.each([
      ['半分を超える(5 字に 3 つ)', '日 本 語 文書', '日本語文書'],
      ['ちょうど半分(4 字に 2 つ)', '日 本 語文', '日 本 語文'],
    ])('F-002/AC-7 日本語の字の間の空白が%sとき、「%s」は「%s」になる', (_label, input, expected) => {
      expect(spaced(input)).toEqual([expected]);
    });

    it('F-002/AC-7 ふつうの文書は、一部の段落が 1 字ずつ区切られていても変えない', () => {
      const blocks = ['契 約 書', 'この契約は第 1 条に定める期間を過ぎると終わる', 'Storage Rental の契約', 'A B C'];

      expect(spaced(...blocks)).toEqual(blocks);
    });

    it('F-002/AC-7 空白を詰めた行にも、かたまりの箱が付き、改行では分ける', () => {
      const lines = pdfLines(
        [block('高 知 県\n契 約 書')],
        [page(1, item('高 知 県', 100, 700), item('契 約 書', 100, 680))],
      );

      expect(lines).toEqual([
        { text: '高知県', page: 1, box: [100, 700, 150, 710], continues: false },
        { text: '契約書', page: 1, box: [100, 680, 150, 690], continues: true },
      ]);
    });
  });
});
