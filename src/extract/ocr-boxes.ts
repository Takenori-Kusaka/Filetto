import type { ImageTurn, OcrExtent, PageFrame, RawBlock } from './protocol.js';

export type { ImageTurn, OcrExtent, PageFrame };

/**
 * 文書の全体を OCR で読んだ PDF の矩形を、PDF の座標へ直す(F-002 基準30・32)。
 *
 * Xberg 1.5.5 は、一部のページだけを OCR で読んだ文書では PDF の座標を返すが、全体を OCR で読んだ文書では、
 * ページを描いた画像の画素(原点は左下)のまま返す。画素の大きさは、スキャンの解像度によってページごとに違い、出力に無い。
 * OCR の行の四角形は同じ画像の画素で、原点が左上なので、2 つを照らし合わせると画像の高さが分かる。
 */

/** 高さを決めるのに要る、一致の数の下限(段落 1 つの上端と下端) */
const MINIMUM_VOTES = 2;

/**
 * ページを描いた画像の高さ(画素)。段落の上端 y1 と、その最初の行の上端 top の和は、どの段落でも画像の高さになる
 * (下端どうしも同じ)。すべての組の和を数え、最も多い値を採る。決められなければ null
 */
function imageHeightOf(boxes: readonly (readonly number[])[], extents: readonly OcrExtent[]): number | null {
  const votes = new Map<number, number>();
  for (const [, y0 = Number.NaN, , y1 = Number.NaN] of boxes) {
    for (const { top, bottom } of extents) {
      for (const height of [Math.round(y1 + top), Math.round(y0 + bottom)]) votes.set(height, (votes.get(height) ?? 0) + 1);
    }
  }
  const [first, second] = [...votes].sort((a, b) => b[1] - a[1]);
  if (first === undefined || first[1] < MINIMUM_VOTES || first[1] === second?.[1]) return null;
  return first[0];
}

/** 画素の矩形を持つ段落を、PDF の座標の矩形を持つ段落にする。換算の比が決まらないページの矩形は null にする(推定しない) */
export function toPdfBoxes(blocks: readonly RawBlock[], frames: readonly PageFrame[], extents: readonly OcrExtent[]): RawBlock[] {
  const converters = new Map<number, ((box: readonly number[]) => readonly number[]) | null>();
  const converterOf = (page: number): ((box: readonly number[]) => readonly number[]) | null => {
    const known = converters.get(page);
    if (known !== undefined) return known;
    const frame = frames.find((candidate) => candidate.page === page);
    const height = imageHeightOf(
      blocks.flatMap((block) => (block.page === page && block.box !== null ? [block.box] : [])),
      extents.filter((extent) => extent.page === page),
    );
    const scale = frame === undefined || height === null ? Number.NaN : frame.height / height;
    const converter =
      frame === undefined || !Number.isFinite(scale) || scale <= 0
        ? null
        : (box: readonly number[]) => box.map((value, index) => (index % 2 === 0 ? frame.originX : frame.originY) + value * scale);
    converters.set(page, converter);
    return converter;
  };
  return blocks.map((block) => {
    if (block.box === null) return block;
    const converter = block.page === null ? null : converterOf(block.page);
    return { ...block, box: converter === null ? null : converter(block.box) };
  });
}

/** 向きを直した画像の画素(x, y の並び)を、直す前の画像の画素へ戻す。戻し方が分からなければ null(推定しない) */
export function toOriginalPoints(points: readonly number[], { degrees, width, height }: ImageTurn): number[] | null {
  if (!(width > 0 && height > 0)) return null;
  const turned: Readonly<Record<number, (x: number, y: number) => [number, number]>> = {
    90: (x, y) => [height - y, x],
    180: (x, y) => [width - x, height - y],
    270: (x, y) => [y, width - x],
  };
  const turn = turned[degrees];
  if (turn === undefined) return null;
  return points.flatMap((x, index) => (index % 2 === 0 ? turn(x, points[index + 1] as number) : []));
}
