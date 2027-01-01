// 原本(PDF のページ・画像)を描き、該当箇所を枠で囲む。
// 原本は「保存」の形で配られるので、取得した中身を canvas へ描く(原本をページとして開かない)。
import type { SearchHit } from '@filetto/core';

export type KnownLocation = Extract<SearchHit['location'], { status: 'known' }>;
type Position = KnownLocation['positions'][number];

export type DrawResult = { readonly status: 'drawn'; readonly figure: HTMLElement; readonly pages: number } | { readonly status: 'changed' | 'missing' | 'failed' };

/** 描いた絵。areas は、囲む場所の頂点(x, y の並び。絵の画素) */
interface Drawing {
  readonly canvas: HTMLCanvasElement;
  readonly areas: readonly (readonly number[])[];
  /** PDF のページの数。画像は 1 */
  readonly pages: number;
}

const SVG = 'http://www.w3.org/2000/svg';
/** 拡大しても読めるように、表示の幅より細かく描く倍率の下限 */
const MINIMUM_DENSITY = 2;
/** 枠の線が字に重ならないように、PDF の矩形を外へ広げる幅(PDF の座標) */
const MARGIN = 2;

const numbers = (value: unknown, length: number): readonly number[] | null =>
  Array.isArray(value) && value.length === length && value.every((item) => typeof item === 'number') ? (value as number[]) : null;

/** 日本語の文字の対応表・標準のフォント・画像の復号の部品。名前から、配っている場所を引く */
const PDF_DATA = new Map(
  Object.entries(
    import.meta.glob<string>(
      ['../../node_modules/pdfjs-dist/cmaps/*.bcmap', '../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}', '../../node_modules/pdfjs-dist/wasm/{jbig2,openjpeg,qcms_bg}.wasm'],
      { query: '?url&no-inline', import: 'default', eager: true },
    ),
  ).map(([file, url]) => [file.slice(file.lastIndexOf('/') + 1), url]),
);

class PdfData {
  async fetch({ filename }: { filename: string }): Promise<Uint8Array> {
    const url = PDF_DATA.get(filename);
    if (url === undefined) throw new Error(`no such data: ${filename}`);
    const response = await fetch(new URL(url, document.baseURI));
    if (!response.ok) throw new Error(`cannot load: ${filename}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

let pdfjsLoading: Promise<typeof import('pdfjs-dist')> | undefined;

/** pdf.js は大きいので、PDF を最初に描くときに読み込む */
function loadPdfjs(): Promise<typeof import('pdfjs-dist')> {
  pdfjsLoading ??= Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?worker')]).then(([pdfjs, worker]) => {
    pdfjs.GlobalWorkerOptions.workerPort = new worker.default();
    return pdfjs;
  });
  // 読み込みに失敗したら、次に選んだときにやり直す
  pdfjsLoading.catch(() => (pdfjsLoading = undefined));
  return pdfjsLoading;
}

async function drawPdf(data: ArrayBuffer, positions: readonly Position[], width: number): Promise<Drawing> {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({ data: new Uint8Array(data), BinaryDataFactory: PdfData, useWorkerFetch: false, verbosity: 0 });
  try {
    const pdf = await task.promise;
    const pageNumber = Number(positions[0]?.['page']);
    const page = await pdf.getPage(pageNumber);
    const density = Math.max(MINIMUM_DENSITY, window.devicePixelRatio);
    const viewport = page.getViewport({ scale: (width * density) / page.getViewport({ scale: 1 }).width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    await page.render({ canvas, viewport }).promise;
    const areas = positions
      .filter((position) => position['page'] === pageNumber)
      .flatMap((position) => {
        const box = numbers(position['box'], 4) as readonly [number, number, number, number] | null;
        if (box === null) return [];
        const [x0, y0, x1, y1] = box;
        // 回転したページでも合うように、4 つの角をそれぞれ絵の座標へ移す
        return [[[x0 - MARGIN, y0 - MARGIN], [x1 + MARGIN, y0 - MARGIN], [x1 + MARGIN, y1 + MARGIN], [x0 - MARGIN, y1 + MARGIN]].flatMap(([x, y]) => viewport.convertToViewportPoint(x as number, y as number) as number[])];
      });
    return { canvas, areas, pages: pdf.numPages };
  } finally {
    await task.destroy();
  }
}

/**
 * JPEG の向きの指定(EXIF の Orientation。1〜8)を読み取り、指定を読めなくした写しを返す。指定が無いか、読めなければ 1。
 * ブラウザに向きを直させると、画素の座標で持つ位置と合わなくなるので、絵と位置を同じ式で自分で回す
 */
function takeOrientation(data: ArrayBuffer): { readonly bytes: Uint8Array<ArrayBuffer>; readonly orientation: number } {
  const bytes = new Uint8Array(data.slice(0));
  const view = new DataView(bytes.buffer);
  let orientation = 1;
  if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) return { bytes, orientation };
  // 区画は、印(2 バイト)と長さ(2 バイト)から始まる。画像の本体(0xffda)より前だけを見る
  for (let at = 2; at + 10 <= bytes.length && bytes[at] === 0xff && bytes[at + 1] !== 0xda; at += 2 + view.getUint16(at + 2)) {
    if (bytes[at + 1] !== 0xe1 || String.fromCharCode(...bytes.subarray(at + 4, at + 8)) !== 'Exif') continue;
    try {
      // 'Exif' と 0 が 2 つの後に、TIFF の形で項目が並ぶ
      const tiff = at + 10;
      const little = view.getUint16(tiff) === 0x4949;
      const first = tiff + view.getUint32(tiff + 4, little);
      for (let entry = 0; entry < view.getUint16(first, little); entry += 1) {
        const item = first + 2 + entry * 12;
        if (view.getUint16(item, little) === 0x0112) orientation = view.getUint16(item + 8, little);
      }
    } catch {
      // 壊れた区画。向きの指定が無いものとして描く
    }
    bytes.fill(0, at + 4, at + 8);
  }
  return { bytes, orientation: orientation >= 1 && orientation <= 8 ? orientation : 1 };
}

/** PNG の向きの指定(eXIf の区画)を取り除く。当てるブラウザと当てないブラウザが在るので、どれでも画素のまま描かせる */
function withoutPngOrientation(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer>[] {
  const view = new DataView(bytes.buffer);
  if (bytes.length < 8 || view.getUint32(0) !== 0x89504e47) return [bytes];
  const kept: Uint8Array<ArrayBuffer>[] = [bytes.subarray(0, 8)];
  // 区画は、長さ(4 バイト)・名前(4 バイト)・中身・検査の値(4 バイト)
  for (let at = 8; at < bytes.length; ) {
    const end = at + 8 <= bytes.length ? at + 12 + view.getUint32(at) : bytes.length;
    if (String.fromCharCode(...bytes.subarray(at + 4, at + 8)) !== 'eXIf') kept.push(bytes.subarray(at, end));
    at = end;
  }
  return kept;
}

type Matrix = readonly [number, number, number, number, number, number];

/** 向きの指定ごとの、画素の座標から見せる座標への変換(canvas の transform と同じ並び) */
function matrixOf(orientation: number, width: number, height: number): Matrix {
  const matrices: readonly Matrix[] = [
    [1, 0, 0, 1, 0, 0],
    [-1, 0, 0, 1, width, 0],
    [-1, 0, 0, -1, width, height],
    [1, 0, 0, -1, 0, height],
    [0, 1, 1, 0, 0, 0],
    [0, 1, -1, 0, height, 0],
    [0, -1, -1, 0, height, width],
    [0, -1, 1, 0, 0, width],
  ];
  return matrices[orientation - 1] as Matrix;
}

async function drawImage(data: ArrayBuffer, positions: readonly Position[]): Promise<Drawing> {
  const { bytes, orientation } = takeOrientation(data);
  const bitmap = await createImageBitmap(new Blob(withoutPngOrientation(bytes)));
  const matrix = matrixOf(orientation, bitmap.width, bitmap.height);
  const [a, b, c, d, e, f] = matrix;
  const canvas = document.createElement('canvas');
  // 5〜8 は、縦と横が入れ替わる
  [canvas.width, canvas.height] = orientation >= 5 ? [bitmap.height, bitmap.width] : [bitmap.width, bitmap.height];
  const context = canvas.getContext('2d');
  context?.setTransform(...matrix);
  context?.drawImage(bitmap, 0, 0);
  bitmap.close();
  const areas = positions.flatMap((position) => {
    const points = numbers(position['points'], 8);
    if (points === null) return [];
    return [points.flatMap((x, index) => (index % 2 === 0 ? [a * x + c * (points[index + 1] as number) + e, b * x + d * (points[index + 1] as number) + f] : []))];
  });
  return { canvas, areas, pages: 1 };
}

function figureOf({ canvas, areas }: Drawing, label: string): HTMLElement {
  const figure = document.createElement('div');
  figure.className = 'figure';
  figure.style.setProperty('--natural', `${canvas.width}px`);
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', label);
  const marks = document.createElementNS(SVG, 'svg');
  marks.setAttribute('viewBox', `0 0 ${canvas.width} ${canvas.height}`);
  marks.setAttribute('aria-hidden', 'true');
  for (const area of areas) {
    const polygon = document.createElementNS(SVG, 'polygon');
    polygon.setAttribute('points', area.join(' '));
    polygon.setAttribute('class', 'mark-area');
    marks.append(polygon);
  }
  figure.append(canvas, marks);
  return figure;
}

/** 原本を取得して描く。例外を投げない */
export async function drawOriginal(url: string, location: KnownLocation, options: { label: string; width: number }): Promise<DrawResult> {
  try {
    const response = await fetch(url);
    if (response.status === 409) return { status: 'changed' };
    if (response.status === 404) return { status: 'missing' };
    if (!response.ok) return { status: 'failed' };
    const data = await response.arrayBuffer();
    const isPdf = location.positions[0]?.kind === 'page-box';
    const drawing = await (isPdf ? drawPdf(data, location.positions, options.width) : drawImage(data, location.positions));
    return { status: 'drawn', figure: figureOf(drawing, options.label), pages: drawing.pages };
  } catch {
    return { status: 'failed' };
  }
}
