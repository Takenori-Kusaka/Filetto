import { describe, expect, it } from 'vitest';
import type { RawBlock, RawDocument } from '../../src/extract/protocol.js';
import { toSegments, type PositionSource } from '../../src/extract/segments.js';

const documentOf = (parts: Partial<RawDocument>): RawDocument => ({
  content: '',
  usedOcr: false,
  blocks: [],
  sheets: [],
  lines: [],
  pdfPages: [],
  ...parts,
});
const block = (text: string, options: Partial<RawBlock> = {}): RawBlock => ({
  text,
  page: 1,
  box: null,
  table: false,
  ...options,
});
const POINTS = [10, 20, 110, 20, 110, 40, 10, 40];

// kind は定義のファイルから来る名前なので、source と違う名前を渡して、そのまま使われることも見る。
describe('抽出の結果から、部分と位置を組み立てる(toSegments)', () => {
  describe('sheet', () => {
    const rows = [
      ['品名', '', '数量'],
      ['', '', ''],
      ['', 'りんご', '12'],
    ];

    it('F-002/AC-8 F-002/AC-31 空でないセルの在る行ごとに 1 つで、行と列の番号は origin に添字を足したもの', () => {
      const document = documentOf({
        sheets: [
          { name: '在庫', rows, origin: { row: 3, column: 2 } },
          { name: '契約', rows: [['期間']], origin: { row: 1, column: 1 } },
        ],
      });

      expect(toSegments(document, 'sheet', 'cells')).toEqual([
        { text: '在庫 行3: 品名 | 数量', position: { kind: 'cells', sheet: '在庫', row: 3, columns: [2, 4] } },
        { text: '在庫 行5: りんご | 12', position: { kind: 'cells', sheet: '在庫', row: 5, columns: [3, 4] } },
        { text: '契約 行1: 期間', position: { kind: 'cells', sheet: '契約', row: 1, columns: [1] } },
      ]);
    });

    it('F-002/AC-32 origin が分からなければ、行番号を付けず、位置は null', () => {
      expect(toSegments(documentOf({ sheets: [{ name: '在庫', rows, origin: null }] }), 'sheet', 'cells')).toEqual([
        { text: '在庫: 品名 | 数量', position: null },
        { text: '在庫: りんご | 12', position: null },
      ]);
    });
  });

  describe('image', () => {
    it('F-002/AC-30 空でない行ごとに 1 つで、四角形の 8 つの数を持つ', () => {
      const other = POINTS.map((value) => value + 0.5);
      const document = documentOf({
        lines: [
          { text: '家計調査', points: POINTS },
          { text: '', points: POINTS },
          { text: '報告', points: other },
        ],
      });

      expect(toSegments(document, 'image', 'quad')).toEqual([
        { text: '家計調査', position: { kind: 'quad', points: POINTS } },
        { text: '報告', position: { kind: 'quad', points: other } },
      ]);
    });

    it.each([
      ['無い', null],
      ['7 つ', POINTS.slice(1)],
      ['9 つ', [...POINTS, 1]],
      ['NaN を含む', [...POINTS.slice(1), Number.NaN]],
      ['無限大を含む', [Number.POSITIVE_INFINITY, ...POINTS.slice(1)]],
    ])('F-002/AC-32 points が%sなら、文字を残して位置は null', (_label, points) => {
      expect(toSegments(documentOf({ lines: [{ text: '家計調査', points }] }), 'image', 'quad')).toEqual([
        { text: '家計調査', position: null },
      ]);
    });
  });

  it('F-002/AC-30 image は、turn が在れば四角形を元の画像の画素へ戻す', () => {
    const document = documentOf({ lines: [{ text: '家計調査', points: POINTS }], turn: { degrees: 90, width: 400, height: 300 } });

    expect(toSegments(document, 'image', 'quad')).toEqual([
      { text: '家計調査', position: { kind: 'quad', points: [280, 10, 280, 110, 260, 110, 260, 10] } },
    ]);
  });

  it('F-002/AC-30 F-002/AC-32 image は、turn が null なら四角形をそのまま使い、戻し方が分からなければ位置は null', () => {
    const lines = [{ text: '家計調査', points: POINTS }];

    expect(toSegments(documentOf({ lines, turn: null }), 'image', 'quad')).toEqual([{ text: '家計調査', position: { kind: 'quad', points: POINTS } }]);
    expect(toSegments(documentOf({ lines, turn: { degrees: 90, width: 0, height: 0 } }), 'image', 'quad')).toEqual([{ text: '家計調査', position: null }]);
  });

  it('F-002/AC-30 F-002/AC-32 slide は番号を持ち、番号が無ければ位置は null', () => {
    const blocks = [block('表紙', { page: 1 }), block('本文', { page: 3 }), block('注記', { page: null })];

    expect(toSegments(documentOf({ blocks }), 'slide', 'sheet-of-deck')).toEqual([
      { text: '表紙', position: { kind: 'sheet-of-deck', slide: 1 } },
      { text: '本文', position: { kind: 'sheet-of-deck', slide: 3 } },
      { text: '注記', position: null },
    ]);
  });

  it('F-002/AC-30 order は 0 からの通し番号を持つ', () => {
    const blocks = [block('見出し', { page: null }), block('本文'), block('結び')];

    expect(toSegments(documentOf({ blocks }), 'order', 'line')).toEqual([
      { text: '見出し', position: { kind: 'line', index: 0 } },
      { text: '本文', position: { kind: 'line', index: 1 } },
      { text: '結び', position: { kind: 'line', index: 2 } },
    ]);
  });

  describe('page', () => {
    it('F-002/AC-29 F-002/AC-30 行ごとにページと箱を持ち、続きの行だけが continues の欄を持つ', () => {
      const document = documentOf({
        blocks: [block('alpha\nbeta', { page: 2 }), block('gamma', { page: 2 })],
        pdfPages: [
          {
            page: 2,
            items: [
              { text: 'alpha', box: [100, 700, 150, 710] },
              { text: 'beta', box: [100, 680, 140, 690] },
              { text: 'gamma', box: [100, 600, 150, 610] },
            ],
          },
        ],
      });

      // toStrictEqual は、値が undefined の欄が在ることも見分ける。
      expect(toSegments(document, 'page', 'rect')).toStrictEqual([
        { text: 'alpha', position: { kind: 'rect', page: 2, box: [100, 700, 150, 710] } },
        { text: 'beta', position: { kind: 'rect', page: 2, box: [100, 680, 140, 690] }, continues: true },
        { text: 'gamma', position: { kind: 'rect', page: 2, box: [100, 600, 150, 610] } },
      ]);
    });

    it('F-002/AC-30 文字の座標が無ければ、段落の箱を位置にする', () => {
      const document = documentOf({ blocks: [block('alpha', { box: [1, 2, 3, 4] })] });

      expect(toSegments(document, 'page', 'rect')).toStrictEqual([
        { text: 'alpha', position: { kind: 'rect', page: 1, box: [1, 2, 3, 4] } },
      ]);
    });

    it.each([
      ['無い', null],
      ['3 つの数', [1, 2, 3]],
      ['5 つの数', [1, 2, 3, 4, 5]],
      ['NaN を含む', [1, 2, 3, Number.NaN]],
      ['無限大を含む', [Number.NEGATIVE_INFINITY, 2, 3, 4]],
    ])('F-002/AC-32 箱が%sなら、文字を残して位置は null', (_label, box) => {
      expect(toSegments(documentOf({ blocks: [block('alpha', { box })] }), 'page', 'rect')).toStrictEqual([
        { text: 'alpha', position: null },
      ]);
    });
  });

  describe('部分が 1 つも無いとき', () => {
    const SOURCES: readonly PositionSource[] = ['page', 'slide', 'sheet', 'image', 'order'];

    it.each(SOURCES)('F-002/AC-32 %s: content の前後の空白を除き、位置の無い 1 つとして返す', (source) => {
      const document = documentOf({ content: ' \n契約の期間\n三年\n ' });

      expect(toSegments(document, source, 'any')).toStrictEqual([{ text: '契約の期間\n三年', position: null }]);
    });

    it.each(SOURCES)('F-002/AC-25 %s: content も空か空白だけなら、空の配列', (source) => {
      expect(toSegments(documentOf({ content: '' }), source, 'any')).toEqual([]);
      expect(toSegments(documentOf({ content: ' \n ' }), source, 'any')).toEqual([]);
    });

    it('F-002/AC-8 シートのすべての行が空のときも、content を返す', () => {
      const sheets = [{ name: '在庫', rows: [['', '']], origin: { row: 1, column: 1 } }];

      expect(toSegments(documentOf({ sheets, content: '在庫' }), 'sheet', 'cells')).toEqual([
        { text: '在庫', position: null },
      ]);
    });

    it('F-002/AC-29 部分が在れば、content は加えない', () => {
      const document = documentOf({ blocks: [block('本文')], content: '本文と、ほかの文字' });

      expect(toSegments(document, 'order', 'line').map((segment) => segment.text)).toEqual(['本文']);
    });
  });
});
