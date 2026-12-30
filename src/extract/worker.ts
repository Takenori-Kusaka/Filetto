/**
 * 抽出の子プロセス。Xberg(ネイティブの部品)を、サーバーと別のプロセスで動かす(ADR-0009 決定4)。
 * ソースのまま(Node.js の型の除去)でも、ビルドした JS でも動くよう、ほかのモジュールは型だけを読む。
 */
import { createCanvas, loadImage } from '@napi-rs/canvas';
import * as xberg from '@xberg-io/xberg';
import type { ExtractedDocument, ExtractionConfig } from '@xberg-io/xberg';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as spreadsheet from 'xlsx';
import type { ExtractRequest, ExtractResponse, ImageTurn, OcrExtent, PageFrame, RawBlock, RawDocument, RawLine, RawPdfPage, RawSheet } from './protocol.js';

const IMAGE = /\.(png|jpe?g)$/i;
const EXCEL = /\.xlsx?$/i;
const PDF = /\.pdf$/i;

function configFor(name: string, autoRotate = true): ExtractionConfig {
  return {
    useCache: false,
    forceOcr: IMAGE.test(name),
    outputFormat: 'plain',
    includeDocumentStructure: true,
    ocr: {
      enabled: true,
      // 横や逆さに撮った写真と、横向きのままのスキャンを、向きを直してから読む
      autoRotate,
      backend: 'paddle-ocr',
      language: ['ja'],
      paddleOcrSettings: { language: 'japan' },
      elementConfig: { includeElements: true },
    },
  };
}

type DocumentNode = NonNullable<NonNullable<ExtractedDocument['document']>['nodes']>[number];

function textOf(content: DocumentNode['content'], cellSeparator: string): string {
  switch (content.node_type) {
    case 'table': {
      const rows = new Map<number, string[]>();
      for (const cell of content.grid.cells ?? []) {
        if (cell.content.trim() === '') continue;
        const row = rows.get(cell.row) ?? [];
        row.push(cell.content.trim().replace(/\s*\n\s*/g, ' '));
        rows.set(cell.row, row);
      }
      return [...rows.values()].map((row) => row.join(cellSeparator)).join('\n');
    }
    case 'definition_item':
      return `${content.term}: ${content.definition}`;
    case 'raw_block':
      return content.content;
    case 'metadata_block':
      return content.entries.map((entry) => `${entry.key}: ${entry.value}`).join('\n');
    default:
      return 'text' in content ? content.text : '';
  }
}

function boxOf(bbox: DocumentNode['bbox']): readonly number[] | null {
  if (bbox === undefined || bbox === null) return null;
  const { x0, y0, x1, y1 } = bbox;
  return x0 === undefined || y0 === undefined || x1 === undefined || y1 === undefined ? null : [x0, y0, x1, y1];
}

function blocksOf(document: ExtractedDocument, cellSeparator: string): RawBlock[] {
  return (document.document?.nodes ?? [])
    .map((node) => ({
      text: textOf(node.content, cellSeparator).trim(),
      table: node.content.node_type === 'table',
      page: node.page ?? null,
      box: boxOf(node.bbox),
    }))
    .filter((block) => block.text !== '');
}

/**
 * 格子の左上の、実際の行・列を求める。Xberg の格子は先頭の空の行と列を落とすので、添字は実際の番号と一致しない。
 * 別の部品(SheetJS)で値の在る範囲を求め、格子の値がその位置に在ることを確かめる。1 つでも食い違えば null(推定しない)。
 */
function originOf(sheet: spreadsheet.WorkSheet | undefined, rows: readonly (readonly string[])[]): RawSheet['origin'] {
  if (sheet === undefined) return null;
  let row = Number.POSITIVE_INFINITY;
  let column = Number.POSITIVE_INFINITY;
  const filled = new Set<string>();
  for (const [address, cell] of Object.entries(sheet)) {
    if (address.startsWith('!') || cell.v === undefined || String(cell.v).trim() === '') continue;
    const at = spreadsheet.utils.decode_cell(address);
    row = Math.min(row, at.r);
    column = Math.min(column, at.c);
    filled.add(`${at.r},${at.c}`);
  }
  if (filled.size === 0) return null;
  const fits = rows.every((cells, r) => cells.every((value, c) => value.trim() === '' || filled.has(`${r + row},${c + column}`)));
  return fits ? { row: row + 1, column: column + 1 } : null;
}

function sheetsOf(document: ExtractedDocument, content: Uint8Array): RawSheet[] {
  let book: spreadsheet.WorkBook | undefined;
  try {
    book = spreadsheet.read(content, { type: 'array' });
  } catch {
    // 行・列の番号が分からないだけなので、文字は使う
  }
  return (document.pages ?? []).flatMap((page) =>
    (page.tables ?? []).map((table) => {
      const name = page.sheetName ?? '';
      const rows = table.cells ?? [];
      return { name, rows, origin: originOf(book?.Sheets[name], rows) };
    }),
  );
}

/** mirroredWidth は、左右を戻して読んだ画像の幅。元の画素へ戻すために渡す */
function linesOf(document: ExtractedDocument, mirroredWidth: number | null): RawLine[] {
  return (document.ocrElements ?? []).map((element) => {
    const geometry = element.geometry as { points?: readonly { x: number; y: number }[] } | undefined;
    const points = geometry?.points?.flatMap((point) => [mirroredWidth === null ? point.x : mirroredWidth - point.x, point.y]);
    return { text: element.text ?? '', points: points?.length === 8 ? points : null };
  });
}

/** 向きを直して読んだときだけ値を返す。大きさか角度が無ければ、位置を戻せないので大きさを 0 にする(位置なしになる) */
function turnOf(document: ExtractedDocument): ImageTurn | null {
  const facts = (document.metadata?.additional ?? {}) as Readonly<Record<string, unknown>>;
  if (facts['auto_rotated'] !== true || facts['ocr_backend_rotation_undone'] === true) return null;
  const [degrees, width, height] = ['orientation_degrees', 'ocr_processed_image_width', 'ocr_processed_image_height'].map((key) => Number(facts[key] ?? 0));
  return { degrees: degrees as number, width: width as number, height: height as number };
}

const PDFJS = path.join(path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.mjs')), '../..');
/** pdf.js は、Node.js では URL ではなくファイルのパスとして読む。末尾の区切りが要る */
const pdfjsData = (name: string): string => `${path.join(PDFJS, name).split(path.sep).join('/')}/`;

/** 文字のかたまりを囲む箱。transform の向き(回転)に沿って幅と高さを取る */
function itemBox(transform: readonly number[], width: number, height: number): [number, number, number, number] {
  const [a = 1, b = 0, c = 0, d = 1, x = 0, y = 0] = transform;
  const along = Math.hypot(a, b) || 1;
  const up = Math.hypot(c, d) || 1;
  const xs = [0, (a / along) * width, (c / up) * height, (a / along) * width + (c / up) * height].map((value) => x + value);
  const ys = [0, (b / along) * width, (d / up) * height, (b / along) * width + (d / up) * height].map((value) => y + value);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** PDF の文字の座標を読む。読めないときは空(位置なしになるだけで、文字の抽出は続ける) */
async function pdfPagesOf(content: Uint8Array): Promise<RawPdfPage[]> {
  try {
    // pdf.js は渡した領域を使い切るので、写しを渡す
    const task = pdfjs.getDocument({ data: new Uint8Array(content), cMapUrl: pdfjsData('cmaps'), cMapPacked: true, standardFontDataUrl: pdfjsData('standard_fonts'), verbosity: 0 });
    const document = await task.promise;
    const pages: RawPdfPage[] = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const { items } = await page.getTextContent();
      pages.push({
        page: number,
        items: items.flatMap((item) => ('str' in item && item.str.trim() !== '' ? [{ text: item.str, box: itemBox(item.transform as number[], item.width, item.height) }] : [])),
      });
      page.cleanup();
    }
    await task.destroy();
    return pages;
  } catch {
    return [];
  }
}

/** PDF のページの大きさ。形が約束と違えば空(その場合、画素の矩形は使わない) */
function framesOf(document: ExtractedDocument): PageFrame[] {
  const frames = (document.metadata?.additional as { pdf_page_coordinate_frames?: unknown } | undefined)?.pdf_page_coordinate_frames;
  if (!Array.isArray(frames)) return [];
  return (frames as Readonly<Record<string, unknown>>[]).flatMap((frame) => {
    const [page, originX, originY, width, height] = ['page_number', 'origin_x', 'origin_y', 'width', 'height'].map((key) => frame[key]);
    if (frame['unit'] !== 'point' || frame['origin'] !== 'bottom_left') return [];
    if (typeof page !== 'number' || typeof originX !== 'number' || typeof originY !== 'number' || typeof width !== 'number' || typeof height !== 'number') return [];
    return [{ page, originX, originY, width, height }];
  });
}

function ocrExtentsOf(document: ExtractedDocument): OcrExtent[] {
  return (document.ocrElements ?? []).flatMap((element) => {
    const ys = ((element.geometry as { points?: readonly { y: number }[] } | undefined)?.points ?? []).map(({ y }) => y);
    return element.pageNumber === undefined || ys.length === 0 ? [] : [{ page: element.pageNumber, top: Math.min(...ys), bottom: Math.max(...ys) }];
  });
}

async function read(name: string, content: Uint8Array, autoRotate = true): Promise<ExtractedDocument> {
  const result = await xberg.extract({ kind: 'bytes' as xberg.ExtractInputKind, bytes: content, filename: name }, configFor(name, autoRotate));
  const document = result.results?.[0];
  if (document === undefined) throw new Error(result.errors?.length ? JSON.stringify(result.errors[0]).slice(0, 500) : '抽出の結果がありません');
  return document;
}

/** OCR の確かさ(行の平均)がこれより低ければ、読み違いとみて別の向きで読み直す。測った画像では、読めたときが 0.99、誤った向きでは 0.71 以下 */
const SURE = 0.85;

/** 行の確かさの平均。行が無ければ 0 */
function confidenceOf(document: ExtractedDocument): number {
  const elements = document.ocrElements ?? [];
  return elements.reduce((sum, element) => sum + (element.confidence?.recognition ?? 0), 0) / Math.max(1, elements.length);
}

/** 読めた量。確かさで重みを付けた字数 */
function amountOf(document: ExtractedDocument): number {
  return (document.ocrElements ?? []).reduce((sum, element) => sum + (element.confidence?.recognition ?? 0) * (element.text ?? '').length, 0);
}

/** 画像の左右を入れ替える */
async function mirror(content: Uint8Array): Promise<{ readonly content: Uint8Array; readonly width: number }> {
  const image = await loadImage(content);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.scale(-1, 1);
  context.drawImage(image, -image.width, 0);
  return { content: canvas.toBuffer('image/png'), width: image.width };
}

/** 画像を読む。確かに読めなかったときだけ、回さない形、左右を戻した形の順に読み直し、確かに、より多く読めたものを採る */
async function readImage({ name, content }: ExtractRequest): Promise<{ readonly document: ExtractedDocument; readonly mirroredWidth: number | null }> {
  const first = { document: await read(name, content), mirroredWidth: null };
  if (confidenceOf(first.document) >= SURE) return first;
  // 量も比べる。ぼやけた本文を読めているのに、読み直しの確かな 1 行へ置き換えない
  const isBetter = (document: ExtractedDocument): boolean => confidenceOf(document) >= SURE && amountOf(document) > amountOf(first.document);
  // 傾いた画像は、向きの判定が逆さや横向きと取り違えることが在る
  if (turnOf(first.document) !== null) {
    const unturned = await read(name, content, false);
    if (isBetter(unturned)) return { document: unturned, mirroredWidth: null };
  }
  // 文字の無い画像は、読み直しても変わらない
  if ((first.document.ocrElements ?? []).length === 0) return first;
  try {
    const mirrored = await mirror(content);
    const document = await read('mirrored.png', mirrored.content, false);
    if (isBetter(document)) return { document, mirroredWidth: mirrored.width };
  } catch {
    // 左右を入れ替えられない画像。最初の結果を使う
  }
  return first;
}

async function extract(request: ExtractRequest): Promise<RawDocument> {
  const { document, mirroredWidth } = IMAGE.test(request.name) ? await readImage(request) : { document: await read(request.name, request.content), mirroredWidth: null };
  const isImage = IMAGE.test(request.name);
  const isPdf = PDF.test(request.name);
  const usedOcr = isImage || document.metadata?.ocrUsed === true || document.extractionMethod === 'ocr';
  return {
    content: document.content ?? '',
    usedOcr,
    // OCR を使った文書でも、テキスト層の在るページは座標を読める
    // PDF の表は、セルの区切りの印を足さない(原本の文字と照らし合わせるため)
    blocks: blocksOf(document, isPdf ? ' ' : ' | '),
    raster: isPdf && document.extractionMethod === 'ocr' ? { frames: framesOf(document), extents: ocrExtentsOf(document) } : null,
    pdfPages: isPdf ? await pdfPagesOf(request.content) : [],
    sheets: EXCEL.test(request.name) ? sheetsOf(document, request.content) : [],
    lines: isImage ? linesOf(document, mirroredWidth) : [],
    turn: isImage ? turnOf(document) : null,
  };
}

const send = (response: ExtractResponse): void => {
  process.send?.(response);
};

process.on('message', (request: ExtractRequest) => {
  extract(request).then(
    (document) => send({ id: request.id, ok: true, document }),
    (error: unknown) => send({ id: request.id, ok: false, message: error instanceof Error ? error.message : String(error) }),
  );
});
// サーバーが落ちたら、残らずに終わる
process.on('disconnect', () => process.exit(0));
