/** 縮小表示を 1 枚描いて終わるプロセス。引数: 種類(image か pdf)・読むファイル・書くファイル */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';

/** 長辺の画素数(F-006 基準 22) */
const LONG_SIDE = 256;

const [kind, input, output] = process.argv.slice(2) as [string, string, string];

/** 長辺を収める倍率。拡大はしない */
const fit = (width: number, height: number, most = Infinity): number => Math.min(LONG_SIDE / Math.max(width, height), most);
const pixels = (length: number, scale: number): number => Math.max(1, Math.round(length * scale));

async function drawImage() {
  const image = await loadImage(fs.readFileSync(input));
  const scale = fit(image.width, image.height, 1);
  const canvas = createCanvas(pixels(image.width, scale), pixels(image.height, scale));
  const context = canvas.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function drawPdf() {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const root = path.join(path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.mjs')), '../..');
  const document = await pdfjs.getDocument({
    data: new Uint8Array(fs.readFileSync(input)),
    cMapUrl: `${root}/cmaps/`,
    standardFontDataUrl: `${root}/standard_fonts/`,
    wasmUrl: `${root}/wasm/`,
    verbosity: 0,
  }).promise;
  const page = await document.getPage(1);
  const size = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: fit(size.width, size.height) });
  const canvas = createCanvas(pixels(viewport.width, 1), pixels(viewport.height, 1));
  await page.render({ canvas: canvas as never, viewport }).promise;
  return canvas;
}

const canvas = await (kind === 'image' ? drawImage() : drawPdf());
fs.writeFileSync(output, canvas.toBuffer('image/png'));
process.exit(0);
