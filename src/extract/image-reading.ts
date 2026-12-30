import type { ImageReading, RawDocument, RawLine } from './protocol.js';

/** OCR の確かさ(行の平均)がこれより低ければ、読み違いとみて読み直す。測った画像では、読めたときが 0.99、誤った向きでは 0.71 以下 */
const SURE = 0.85;

type Read = { readonly ok: true; readonly document: RawDocument } | { readonly ok: false };

const confidenceOf = (line: RawLine): number => line.confidence ?? 0;

function isSure({ lines }: RawDocument): boolean {
  return lines.reduce((sum, line) => sum + confidenceOf(line), 0) >= SURE * lines.length;
}

/** 読めた量。確かさで重みを付けた字数 */
function amountOf({ lines }: RawDocument): number {
  return lines.reduce((sum, line) => sum + confidenceOf(line) * line.text.length, 0);
}

/** 左右を戻して読んだ行の座標を、元の画像の画素へ戻す */
function toOriginal(document: RawDocument): RawDocument {
  const { mirroredWidth } = document;
  if (mirroredWidth === undefined) return document;
  return { ...document, lines: document.lines.map((line) => ({ ...line, points: line.points?.map((value, index) => (index % 2 === 0 ? mirroredWidth - value : value)) ?? null })) };
}

/**
 * 画像を読む。確かに読めなかったときだけ、向きを回さない形、左右を戻した形の順に読み直す。
 * 読み直しは、確かに、1 回目より多く読めたときだけ採る(ぼやけた本文を、確かな 1 行へ置き換えない)
 */
export async function readImage<Outcome extends Read>(read: (reading: ImageReading) => Promise<Outcome>): Promise<Outcome> {
  const first = await read('auto');
  // 文字の無い画像は、読み直しても変わらない
  if (!first.ok || isSure(first.document)) return first;
  // 傾いた画像は、向きの判定が逆さや横向きと取り違えることが在る。回していなければ、同じ結果になるので読まない
  const others: readonly ImageReading[] = first.document.turn ? ['as-is', 'mirrored'] : ['mirrored'];
  for (const reading of others) {
    const again = await read(reading);
    if (again.ok && isSure(again.document) && amountOf(again.document) > amountOf(first.document)) return { ...again, document: toOriginal(again.document) };
  }
  return first;
}
