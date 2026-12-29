import { describe, expect, it } from 'vitest';
import { toOriginalPoints, toPdfBoxes, type OcrExtent, type PageFrame } from '../../src/extract/ocr-boxes.js';
import type { RawBlock } from '../../src/extract/protocol.js';

// どのページも 612 x 720 pt。画像の高さは 150 DPI で 1500、288 DPI で 2880、300 DPI で 3000 画素。
function frame(page: number, origin: readonly [number, number] = [0, 0]): PageFrame {
  return { page, originX: origin[0], originY: origin[1], width: 612, height: 720 };
}

function block(page: number | null, box: readonly number[] | null, text = '段落', table = false): RawBlock {
  return { text, page, box, table };
}

function line(page: number, top: number, bottom: number): OcrExtent {
  return { page, top, bottom };
}

function expectBox(actual: RawBlock | undefined, expected: readonly number[]): void {
  expect(actual?.box).toHaveLength(4);
  expected.forEach((value, index) => expect(actual?.box?.[index]).toBeCloseTo(value, 3));
}

// 150 DPI のページ: 3 行の段落と 2 行の段落。
const PARAGRAPHS = [block(1, [100, 1290, 1100, 1400], '一'), block(1, [200, 1000, 900, 1080], '二')];
const LINES = [line(1, 100, 130), line(1, 140, 170), line(1, 180, 210), line(1, 420, 450), line(1, 460, 500)];

describe('OCR の矩形を PDF の座標へ直す(toPdfBoxes)', () => {
  it('F-002/AC-30 複数行の段落の box を、PDF の座標・原点は左下へ直す', () => {
    const result = toPdfBoxes(PARAGRAPHS, [frame(1)], LINES);

    expect(result).toHaveLength(2);
    expectBox(result[0], [48, 619.2, 528, 672]);
    expectBox(result[1], [96, 480, 432, 518.4]);
  });

  it('F-002/AC-30 行が 1 つだけのページでも直す', () => {
    const result = toPdfBoxes([block(1, [100, 1360, 600, 1400])], [frame(1)], [line(1, 100, 140)]);

    expectBox(result[0], [48, 652.8, 288, 672]);
  });

  it('F-002/AC-30 画素の大きさを、解像度の違うページごとに決める', () => {
    const result = toPdfBoxes(
      [block(1, [100, 1360, 600, 1400]), block(2, [400, 2480, 1200, 2680]), block(3, [500, 2700, 1000, 2800])],
      [frame(1), frame(2), frame(3)],
      [line(1, 100, 140), line(2, 200, 280), line(2, 320, 400), line(3, 200, 300)],
    );

    expectBox(result[0], [48, 652.8, 288, 672]);
    expectBox(result[1], [100, 620, 300, 670]);
    expectBox(result[2], [120, 648, 240, 672]);
  });

  it('F-002/AC-30 ページの原点が 0 でなければ、原点を足す', () => {
    const result = toPdfBoxes(PARAGRAPHS, [frame(1, [10, -20])], LINES);

    expectBox(result[0], [58, 599.2, 538, 652]);
    expectBox(result[1], [106, 460, 442, 498.4]);
  });

  it('F-002/AC-30 並びと text・page・table を変えず、box が null の段落はそのまま返す', () => {
    const blocks = [
      block(1, null, '位置なし'),
      block(1, [100, 1290, 1100, 1400], '表', true),
      block(1, [200, 1000, 900, 1080], '本文'),
    ];
    const result = toPdfBoxes(blocks, [frame(1)], LINES);

    expect(result.map(({ text, page, table }) => ({ text, page, table }))).toEqual(
      blocks.map(({ text, page, table }) => ({ text, page, table })),
    );
    expect(result[0]).toEqual(blocks[0]);
    expectBox(result[1], [48, 619.2, 528, 672]);
  });

  it('F-002/AC-30 入力を書き換えない', () => {
    const input = { blocks: PARAGRAPHS, frames: [frame(1, [10, 20])], extents: LINES };
    const before = structuredClone(input);
    toPdfBoxes(input.blocks, input.frames, input.extents);

    expect(input).toEqual(before);
  });

  // 1 ページ目だけが決められない。2 ページ目は、どの場合も直せる。
  it.each<[string, readonly PageFrame[], readonly OcrExtent[]]>([
    ['OCR の行が無い', [frame(1), frame(2)], []],
    ['段落と行が合わない', [frame(1), frame(2)], [line(1, 100, 170)]],
    ['ページの大きさが分からない', [frame(2)], [line(1, 100, 140)]],
  ])('F-002/AC-32 %sページの box は null にし、ほかのページは直す', (_, frames, extents) => {
    const result = toPdfBoxes(
      [block(1, [100, 1360, 600, 1400], '不明'), block(2, [400, 2600, 1200, 2680])],
      frames,
      [...extents, line(2, 200, 280)],
    );

    expect(result[0]).toEqual(block(1, null, '不明'));
    expectBox(result[1], [100, 650, 300, 670]);
  });

  it('F-002/AC-32 page が null の段落の box は null にし、ほかのページは直す', () => {
    const result = toPdfBoxes(
      [block(null, [100, 1360, 600, 1400], '不明'), block(1, [100, 1360, 600, 1400])],
      [frame(1)],
      [line(1, 100, 140)],
    );

    expect(result[0]).toEqual(block(null, null, '不明'));
    expectBox(result[1], [48, 652.8, 288, 672]);
  });

  it('F-002/AC-32 段落が無ければ、空を返す', () => {
    expect(toPdfBoxes([], [frame(1)], LINES)).toEqual([]);
  });
});

describe('向きを直した画像の画素を、元の画像の画素へ戻す(toOriginalPoints)', () => {
  // 直した後の画像は幅 400・高さ 300。90 度と 270 度では、元の画像は幅 300・高さ 400。
  const SIZE = { width: 400, height: 300 };
  const CORNERS = [0, 0, 400, 0, 400, 300, 0, 300];
  // 左上の近くの、横に長い行。
  const LINE = [10, 20, 110, 20, 110, 50, 10, 50];

  it.each<[number, readonly number[], readonly number[]]>([
    [90, [300, 0, 300, 400, 0, 400, 0, 0], [280, 10, 280, 110, 250, 110, 250, 10]],
    [180, [400, 300, 0, 300, 0, 0, 400, 0], [390, 280, 290, 280, 290, 250, 390, 250]],
    [270, [0, 400, 0, 0, 300, 0, 300, 400], [20, 390, 20, 290, 50, 290, 50, 390]],
  ])('F-002/AC-30 時計回りに %i 度回っていた画像の、4 隅と行を、点の順を保って戻す', (degrees, corners, line) => {
    expect(toOriginalPoints(CORNERS, { degrees, ...SIZE })).toEqual(corners);
    expect(toOriginalPoints(LINE, { degrees, ...SIZE })).toEqual(line);
  });

  it.each([
    ['幅が 0', { degrees: 90, width: 0, height: 300 }],
    ['高さが 0', { degrees: 90, width: 400, height: 0 }],
    ['幅が負', { degrees: 180, width: -400, height: 300 }],
    ['高さが負', { degrees: 180, width: 400, height: -300 }],
    ['幅が数でない', { degrees: 270, width: Number.NaN, height: 300 }],
    ['高さが数でない', { degrees: 270, width: 400, height: Number.NaN }],
    ['角度が 0', { degrees: 0, ...SIZE }],
    ['角度が 45', { degrees: 45, ...SIZE }],
    ['角度が -90', { degrees: -90, ...SIZE }],
    ['角度が 360', { degrees: 360, ...SIZE }],
    ['角度が数でない', { degrees: Number.NaN, ...SIZE }],
  ])('F-002/AC-32 %sなら、推定せずに null を返す', (_, turn) => {
    expect(toOriginalPoints(LINE, turn)).toBeNull();
  });
});
