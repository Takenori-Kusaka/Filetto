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

function configFor(name: string, autoRotate: boolean): ExtractionConfig {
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

function linesOf(document: ExtractedDocument): RawLine[] {
  return (document.ocrElements ?? []).map((element) => {
    const geometry = element.geometry as { points?: readonly { x: number; y: number }[] } | undefined;
    const points = geometry?.points?.flatMap((point) => [point.x, point.y]);
    return { text: element.text ?? '', points: points?.length === 8 ? points : null, confidence: element.confidence?.recognition ?? 0 };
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

/** 画像の左右を入れ替える */
async function mirror(content: Uint8Array): Promise<{ readonly content: Uint8Array; readonly width: number }> {
  const image = await loadImage(content);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.scale(-1, 1);
  context.drawImage(image, -image.width, 0);
  return { content: canvas.toBuffer('image/png'), width: image.width };
}

async function extract(request: ExtractRequest): Promise<RawDocument> {
  const { reading } = request;
  const mirrored = reading === 'mirrored' ? await mirror(request.content) : undefined;
  const result = await xberg.extract(
    { kind: 'bytes' as xberg.ExtractInputKind, bytes: mirrored?.content ?? request.content, filename: request.name },
    configFor(request.name, reading === 'auto'),
  );
  const document = result.results?.[0];
  if (document === undefined) throw new Error(result.errors?.length ? JSON.stringify(result.errors[0]).slice(0, 500) : '抽出の結果がありません');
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
    lines: isImage ? linesOf(document) : [],
    turn: isImage ? turnOf(document) : null,
    ...(mirrored === undefined ? {} : { mirroredWidth: mirrored.width }),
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
