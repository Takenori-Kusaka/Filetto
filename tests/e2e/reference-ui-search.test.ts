// 参照実装(web/ をまとめた画面)の検索と該当箇所の表示を、実物のサーバーにつないで、逆プロキシのサブパス(/filetto/)で開き、
// chromium・firefox・webkit のそれぞれで確かめる(F-003 基準 38・39・40・49・50・51、F-006 基準 32)。画面はサーバーが CSP を付けて配る。
// 抽出器・分かち書きは偽の部品で、位置はファイル名ごとに決めてある。原本(PDF・PNG)は、同じ場所に四角を塗った本物を試験の中で作る。
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateSync } from 'node:zlib';
import { chromium, firefox, webkit } from 'playwright';
import type { Browser, BrowserContext, BrowserType, Locator, Page, Request as PageRequest } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Segment } from '../../src/derived/index.js';
import type { ExtractionResult } from '../../src/extract/index.js';
import type { IngestionParts } from '../../src/ingest/index.js';
import { buildHost, startStack } from './harness.js';
import type { Stack } from './harness.js';

const WEB_DIR = path.resolve(import.meta.dirname, '../../web');
const SETUP_TIMEOUT = 120_000;
const TEST_TIMEOUT = 45_000;
/** How long a change of the screen is awaited */
const WAIT = { timeout: 10_000 };
const ACTION_TIMEOUT = 10_000;
/** How long the tests wait before they say that something did NOT happen */
const QUIET_MS = 500;
const MAX_TABS = 40;
/**
 * How far the edges of the frame may be outside of the painted rectangle, in units of the original (points of the PDF, pixels of the image):
 * the canvas has more pixels than the original, and the small pages of this test are shown enlarged
 */
const MARGIN = 3;
/** The error that the frame may have in the other direction (cutting into the rectangle), and the distance of the centers */
const TOLERANCE = 0.75;

const BROWSERS: ReadonlyArray<{ engine: string; type: BrowserType }> = [
  { engine: 'chromium', type: chromium },
  { engine: 'firefox', type: firefox },
  { engine: 'webkit', type: webkit },
];

type Box = readonly [number, number, number, number];
type Color = 'red' | 'blue';
type Position = NonNullable<Segment['position']>;

// --- The originals

interface PdfPage {
  readonly mediaBox: Box;
  readonly rotate?: number;
  /** Painted rectangles, in the coordinates of the PDF (x0, y0, x1, y1; the origin is at the lower left) */
  readonly rects: ReadonlyArray<{ readonly color: Color; readonly box: Box }>;
}

/** The smallest PDF that paints the rectangles */
function pdf(pages: readonly PdfPage[]): Buffer {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] >>`];
  pages.forEach((page, index) => {
    const content = page.rects.map(({ color, box: [x0, y0, x1, y1] }) => `${color === 'red' ? '1 0 0' : '0 0 1'} rg ${x0} ${y0} ${x1 - x0} ${y1 - y0} re f`).join('\n');
    const rotate = page.rotate === undefined ? '' : ` /Rotate ${page.rotate}`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [${page.mediaBox.join(' ')}]${rotate} /Resources << >> /Contents ${4 + index * 2} 0 R >>`);
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let text = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = text.length;
    text += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}

/** A white PNG with one red rectangle (pixels; the origin is at the upper left). exif is the content of a chunk `eXIf` */
function png(width: number, height: number, [x0, y0, x1, y1]: Box, exif?: Buffer): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height, 0xff);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    rows[row] = 0;
    if (y < y0 || y >= y1) continue;
    for (let x = x0; x < x1; x += 1) rows.set([255, 0, 0], row + 1 + x * 3);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), ...(exif === undefined ? [] : [chunk('eXIf', exif)]), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

// --- Photographs with an orientation (EXIF)

type ByteOrder = 'II' | 'MM';

/** The size of the stored pixels, and the rectangle in them: off the center both ways, and wide, so that no two orientations put it at the same place */
const PHOTO = { width: 320, height: 180 };
const PHOTO_BOX: Box = [32, 16, 128, 64];

/** A TIFF header and one IFD: an entry of another tag, then the orientation. `declared` is the number of entries the IFD says it has */
function tiff(order: ByteOrder, orientation: number, declared = 2): Buffer {
  const u16 = (value: number): Buffer => {
    const bytes = Buffer.alloc(2);
    if (order === 'II') bytes.writeUInt16LE(value);
    else bytes.writeUInt16BE(value);
    return bytes;
  };
  const u32 = (value: number): Buffer => {
    const bytes = Buffer.alloc(4);
    if (order === 'II') bytes.writeUInt32LE(value);
    else bytes.writeUInt32BE(value);
    return bytes;
  };
  return Buffer.concat([
    Buffer.from(order, 'latin1'), u16(42), u32(8), u16(declared),
    u16(0x010e), u16(2), u32(4), Buffer.from('abc\0', 'latin1'), // ImageDescription
    u16(0x0112), u16(3), u32(1), u16(orientation), u16(0), // Orientation (SHORT)
    u32(0),
  ]);
}

/** Where the parts of `tiff` end */
const AFTER_FIRST_ENTRY = 8 + 2 + 12;
const AFTER_ORIENTATION = AFTER_FIRST_ENTRY + 12;

interface PhotoCanvas {
  getContext(kind: '2d'): { fillStyle: string; fillRect(x: number, y: number, width: number, height: number): void };
  toBuffer(type: 'image/jpeg', quality: number): Buffer;
}

/** A white JPEG with one red rectangle, without EXIF (drawn with the canvas that pdfjs-dist depends on) */
const PLAIN_JPEG: Buffer = (() => {
  const fromPdfjs = createRequire(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const { createCanvas } = fromPdfjs('@napi-rs/canvas') as { createCanvas(width: number, height: number): PhotoCanvas };
  const canvas = createCanvas(PHOTO.width, PHOTO.height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, PHOTO.width, PHOTO.height);
  context.fillStyle = '#ff0000';
  context.fillRect(PHOTO_BOX[0], PHOTO_BOX[1], PHOTO_BOX[2] - PHOTO_BOX[0], PHOTO_BOX[3] - PHOTO_BOX[1]);
  return canvas.toBuffer('image/jpeg', 95);
})();

/** The JPEG with an APP1 segment of EXIF right after the start of the image */
function withExif(content: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), content]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([PLAIN_JPEG.subarray(0, 2), head, body, PLAIN_JPEG.subarray(2)]);
}

const ORDERS: readonly ByteOrder[] = ['II', 'MM'];
/** Where a stored pixel is seen, by the definition of the orientations of EXIF */
const SEEN: ReadonlyArray<{ orientation: number; label: string; at: (x: number, y: number) => readonly [number, number] }> = [
  { orientation: 1, label: 'そのまま', at: (x, y) => [x, y] },
  { orientation: 2, label: '左右の鏡像', at: (x, y) => [PHOTO.width - x, y] },
  { orientation: 3, label: '180 度', at: (x, y) => [PHOTO.width - x, PHOTO.height - y] },
  { orientation: 4, label: '上下の鏡像', at: (x, y) => [x, PHOTO.height - y] },
  { orientation: 5, label: '縦横の入れ替え', at: (x, y) => [y, x] },
  { orientation: 6, label: '右へ 90 度', at: (x, y) => [PHOTO.height - y, x] },
  { orientation: 7, label: '縦横の入れ替えと 180 度', at: (x, y) => [PHOTO.height - y, PHOTO.width - x] },
  { orientation: 8, label: '左へ 90 度', at: (x, y) => [y, PHOTO.width - x] },
];

/** Pictures that are shown as they are stored. The orientation in them, where there is one, is 6 */
const UPRIGHT: ReadonlyArray<{ name: string; what: string; content: Buffer }> = [
  { name: 'uprightnone.jpg', what: 'EXIF の無い JPEG', content: PLAIN_JPEG },
  { name: 'uprightcut.jpg', what: '向きの前で IFD が切れた JPEG', content: withExif(tiff('II', 6).subarray(0, AFTER_FIRST_ENTRY + 4)) },
  { name: 'uprightheader.jpg', what: 'TIFF の見出しの途中で切れた JPEG', content: withExif(tiff('MM', 6).subarray(0, 6)) },
  { name: 'uprightempty.jpg', what: 'EXIF の中身が無い JPEG', content: withExif(Buffer.alloc(0)) },
  {
    name: 'uprightoffset.jpg',
    what: 'IFD の場所が区画の外を指す JPEG',
    content: withExif(Buffer.concat([Buffer.from('MM\0*', 'latin1'), Buffer.from([0x7f, 0xff, 0xff, 0xf0]), tiff('MM', 6).subarray(8)])),
  },
  { name: 'uprightorder.jpg', what: 'バイト順の印が壊れた JPEG', content: withExif(Buffer.concat([Buffer.from('XX', 'latin1'), tiff('II', 6).subarray(2)])) },
  { name: 'uprightzero.jpg', what: '向きの値が 0 の JPEG', content: withExif(tiff('II', 0)) },
  { name: 'uprightnine.jpg', what: '向きの値が 9 の JPEG', content: withExif(tiff('MM', 9)) },
  { name: 'uprightpng.png', what: 'EXIF の無い PNG', content: png(PHOTO.width, PHOTO.height, PHOTO_BOX) },
  { name: 'uprightpngexif.png', what: '向き 6 の EXIF(eXIf)を持つ PNG', content: png(PHOTO.width, PHOTO.height, PHOTO_BOX, tiff('MM', 6)) },
];
/** The IFD says 5 entries and ends after the orientation (6): whether the orientation counts is open, but the frame must follow the picture */
const HALF_BROKEN = 'halfbroken.jpg';

const orientedName = (order: ByteOrder, orientation: number): string => `exif${order.toLowerCase()}${orientation}.jpg`;
const PHOTOS: Readonly<Record<string, Buffer>> = {
  ...Object.fromEntries(ORDERS.flatMap((order) => SEEN.map(({ orientation }) => [orientedName(order, orientation), withExif(tiff(order, orientation))]))),
  ...Object.fromEntries(UPRIGHT.map(({ name, content }) => [name, content])),
  [HALF_BROKEN]: withExif(tiff('II', 6, 5).subarray(0, AFTER_ORIENTATION)),
};

const PORTRAIT: Box = [0, 0, 200, 300];
const RED: Box = [40, 200, 140, 230];
const BLUE: Box = [100, 50, 180, 90];
const TURNED: Box = [20, 210, 120, 240];
const SHIFTED_PAGE: Box = [50, 30, 250, 330];
const SHIFTED: Box = [70, 250, 150, 280];
const PNG_BOX: Box = [60, 30, 220, 70];

const TWO_PAGES: readonly PdfPage[] = [
  { mediaBox: PORTRAIT, rects: [{ color: 'red', box: RED }, { color: 'blue', box: BLUE }] },
  { mediaBox: PORTRAIT, rotate: 90, rects: [{ color: 'red', box: TURNED }] },
];
/** The same two pages, and a trailing comment that makes the content (and so the revision) its own */
const twoPages = (comment: string): Buffer => Buffer.concat([pdf(TWO_PAGES), Buffer.from(`% ${comment}\n`, 'latin1')]);

// --- What the fake extractor returns

/** The chunks are cut every 40 characters without an overlap, so a part of 39 characters (and its line feed) is one chunk */
const CHUNK = 40;
const part = (text: string, length = CHUNK - 1): string => {
  const missing = length - [...text].length;
  if (missing < 1) throw new Error(`長すぎます: ${text}`);
  return `${text} ${'の'.repeat(missing - 1)}`;
};

const pageBox = (page: number, box: Box): Position => ({ kind: 'page-box', page, box: [...box] });
const imageQuad = ([x0, y0, x1, y1]: Box): Position => ({ kind: 'image-quad', points: [x0, y0, x1, y0, x1, y1, x0, y1] });

/** A character that has no Japanese form in the conversion table: the note `glyph-remaining` */
const REMAINING = '\u{20BB7}';

const SHEET = [
  { row: 11, text: '売上 行11: 見出し | 金額' },
  { row: 12, text: '売上 行12: sheetword common | 100' },
  { row: 13, text: '売上 行13: 合計 | 200' },
];
// The headings of the rows are not in the chunks, and the name of the sheet is there once (`売上` and a line feed)
const sheetPart = (index: number): string => {
  const { row, text } = SHEET[index] as (typeof SHEET)[number];
  return part(text, CHUNK - 1 + `売上 行${row}: `.length - (index === 0 ? 3 : 0));
};
const SHEET_PARTS = SHEET.map((_, index) => sheetPart(index));
const SLIDE_PARTS = [part('最初のスライド'), part('slideword common 二枚目'), part('最後のスライド')];
const ORDER_PARTS = [part('はじめの段落'), part('orderword common 該当する段落'), part('おわりの段落')];
const NOTE_PARTS = [part('noteword 一つ目の段落'), part('二つ目の段落'), part(`残った字は${REMAINING}です`), part('四つ目の段落')];

const ordinals = (parts: readonly string[]): Segment[] => parts.map((text, index) => ({ text, position: { kind: 'ordinal', index } }));

const SEGMENTS: Readonly<Record<string, readonly Segment[]>> = {
  'plan.pdf': [
    { text: 'planword common', position: pageBox(1, RED) },
    { text: '青い四角', position: pageBox(1, BLUE) },
  ],
  'turned.pdf': [{ text: 'turnedword', position: pageBox(2, TURNED) }],
  'shifted.pdf': [{ text: 'shiftedword', position: pageBox(1, SHIFTED) }],
  'across.pdf': [
    { text: 'acrossword', position: pageBox(1, RED) },
    { text: '次のページ', position: pageBox(2, TURNED) },
  ],
  'photo.png': [{ text: 'photoword common', position: imageQuad(PNG_BOX) }],
  ...Object.fromEntries(Object.keys(PHOTOS).map((name) => [name, [{ text: name.replace(/\..*$/, ''), position: imageQuad(PHOTO_BOX) }]])),
  'sales.xlsx': SHEET.map(({ row }, index) => ({ text: SHEET_PARTS[index] as string, position: { kind: 'sheet-cell', sheet: '売上', row, columns: [1, 2] } })),
  'talk.pptx': SLIDE_PARTS.map((text, index) => ({ text, position: { kind: 'slide', slide: index + 1 } })),
  'letter.docx': ordinals(ORDER_PARTS),
  'names.docx': ordinals(NOTE_PARTS),
  'lost.txt': [{ text: `lostword ${REMAINING}`, position: null }],
};

const extractionOf = (name: string, content: Uint8Array): ExtractionResult => {
  const ok = (segments: readonly Segment[]): ExtractionResult => ({ status: 'ok', segments, usedOcr: false, durationMs: 1 });
  if (name === 'scan.png') return { status: 'unreadable', segments: [{ text: 'scanword', position: null }], usedOcr: true, durationMs: 1 };
  if (name === 'broken.docx') return { status: 'failed', reason: 'error', message: 'failed on purpose', durationMs: 1 };
  const known = SEGMENTS[name];
  if (known !== undefined) return ok(known);
  // `<word>-<what happens to it>.<extension>`: a file that one test changes or removes
  const word = name.replace(/\..*$/, '').replaceAll('-', '');
  if (name.endsWith('.pdf')) return ok([{ text: word, position: pageBox(1, RED) }]);
  return ok([{ text: Buffer.from(content).toString('utf8'), position: { kind: 'ordinal', index: 0 } }]);
};

/** Neither processes nor the network: the extraction is decided by the name of the file, and there is no model */
function fakeParts(held: { readonly name: string; readonly released: Promise<void> } | undefined = undefined): IngestionParts {
  return {
    openExtractor: () => ({
      versions: { extractor: 'fake 1' },
      extract: async ({ name, content }) => {
        if (held !== undefined && name === held.name) await held.released;
        return extractionOf(name, content);
      },
      close: async () => undefined,
    }),
    ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
    openTokenizer: async () => ({
      versions: { tokenizer: 'words 1' },
      tokens: (text) =>
        text
          .toLowerCase()
          .split(/[^\p{L}\p{N}]+/u)
          .filter((word) => word !== ''),
    }),
  };
}

const ENDINGS = ['changed.txt', 'missing.txt', 'changed.pdf', 'missing.pdf'] as const;

/** The files of the shared server. Each browser has its own files to change and to remove */
const FILES: Readonly<Record<string, string | Uint8Array>> = {
  'docs/plan.pdf': twoPages('plan'),
  'docs/turned.pdf': twoPages('turned'),
  'docs/across.pdf': twoPages('across'),
  'docs/shifted.pdf': pdf([{ mediaBox: SHIFTED_PAGE, rects: [{ color: 'red', box: SHIFTED }] }]),
  'docs/photo.png': png(320, 180, PNG_BOX),
  ...Object.fromEntries(Object.entries(PHOTOS).map(([name, content]) => [`photos/${name}`, content])),
  'docs/scan.png': png(20, 10, [2, 2, 8, 8]),
  'docs/sales.xlsx': 'sales',
  'docs/talk.pptx': 'talk',
  'docs/letter.docx': 'letter',
  'docs/names.docx': 'names',
  'docs/lost.txt': 'lost',
  ...Object.fromEntries(
    BROWSERS.flatMap(({ engine }) =>
      ENDINGS.map((ending) => {
        const name = `${engine}-${ending}`;
        return [name, ending.endsWith('.pdf') ? twoPages(name) : wordOf(engine, ending)];
      }),
    ),
  ),
};

/** The word that finds the file `<engine>-<ending>` and no other */
function wordOf(engine: string, ending: (typeof ENDINGS)[number]): string {
  return ending.endsWith('.pdf') ? `${engine}${ending.replace('.pdf', '')}` : `${engine}text${ending.replace('.txt', '')}`;
}

// --- The server, seen from outside of the screen

interface ApiHit {
  readonly text: string;
  readonly revision: string;
  readonly files: readonly { readonly id: string; readonly name: string; readonly path: string }[];
}
interface ApiSearch {
  readonly pending: number;
  readonly failed: number;
  readonly hits: readonly ApiHit[];
}

async function apiSearch(stack: Stack, query: string): Promise<ApiSearch> {
  const response = await fetch(`${stack.apiOrigin}/api/search?q=${encodeURIComponent(query)}`);
  if (!response.ok) throw new Error(`GET /api/search: ${response.status}`);
  return (await response.json()) as ApiSearch;
}

async function onlyHit(stack: Stack, query: string): Promise<{ id: string; revision: string; path: string }> {
  const { hits } = await apiSearch(stack, query);
  const file = hits[0]?.files[0];
  if (hits.length !== 1 || hits[0] === undefined || file === undefined) throw new Error(`「${query}」の候補が ${hits.length} 件です(1 件のはず)`);
  return { id: file.id, revision: hits[0].revision, path: file.path };
}

/** How many rows of the ledger record that the place of the document was shown */
function recordedViews(stack: Stack, id: string): { count: number; times: string[] } {
  const ledger = new DatabaseSync(path.join(path.dirname(stack.sourceDir), 'lore', 'filetto.db'), { readOnly: true });
  try {
    const rows = ledger.prepare("SELECT at FROM document_uses WHERE kind = 'view' AND via = 'rest' AND file_key = ?").all(id) as { at: string }[];
    return { count: rows.length, times: rows.map(({ at }) => at) };
  } finally {
    ledger.close();
  }
}

const sourcePath = (stack: Stack, relative: string): string => path.join(stack.sourceDir, ...relative.split('/'));

// --- The screen

interface Session {
  readonly stack: Stack;
  readonly context: BrowserContext;
  readonly page: Page;
  /** Console output of the type `error` (a violation of the CSP is one), and uncaught errors of the page */
  readonly consoleErrors: string[];
  /** `<method> <path below /filetto><query>` of every request to the API */
  readonly calls: string[];
}

const squeeze = (text: string): string => text.replace(/\s+/g, ' ').trim();

const searchboxOf = (page: Page): Locator => {
  const area = page.getByRole('search');
  return area.getByRole('searchbox', { name: '検索する言葉', exact: true }).or(area.getByRole('textbox', { name: '検索する言葉', exact: true }));
};
const searchButtonOf = (page: Page): Locator => page.getByRole('search').getByRole('button', { name: '検索', exact: true });
/** The list of the items of the folder: the screen that is opened first */
const itemsOf = (page: Page): Locator => page.getByRole('grid', { name: '項目', exact: true });
const hitListOf = (page: Page): Locator => page.getByRole('list', { name: '見つかった箇所', exact: true });
const hitsOf = (page: Page): Locator => hitListOf(page).locator(':scope > li, :scope > [role="listitem"]');
const hitOf = (page: Page, filePath: string): Locator => hitsOf(page).filter({ hasText: filePath });
/** The button of the excerpt: its name is the text of the excerpt, which starts with the word */
const excerptOf = (page: Page, word: string): Locator => hitsOf(page).getByRole('button', { name: new RegExp(`(^|\\s)${word}(\\s|$)`) });
const regionOf = (page: Page): Locator => page.getByRole('region', { name: '該当箇所', exact: true });
const headingOf = (page: Page, name: string): Locator => regionOf(page).getByRole('heading', { name, exact: true });
const markOf = (page: Page): Locator => regionOf(page).locator('mark');
const saveOf = (page: Page): Locator => regionOf(page).getByRole('link', { name: '原本を保存', exact: true });
const closeOf = (page: Page): Locator => regionOf(page).getByRole('button', { name: '閉じる', exact: true });

const isFocused = (target: Locator): Promise<boolean> => target.evaluate((element) => element === document.activeElement);

/** The texts of the visible elements of the role that are not empty */
async function visibleTexts(page: Page, role: 'status' | 'alert'): Promise<string[]> {
  return (await page.getByRole(role).allInnerTexts()).map(squeeze).filter((text) => text !== '');
}

const callsTo = (session: Session, pattern: RegExp): string[] => session.calls.filter((call) => pattern.test(call));
const SEARCHES = /^GET \/api\/search\?/;
const VIEWS = /^POST \/api\/documents\/[^/]+\/views$/;

function expectQuiet(session: Session, options: { ignoreFailedResources?: boolean } = {}): void {
  expect(session.consoleErrors.filter((text) => options.ignoreFailedResources !== true || !/Failed to load resource/i.test(text))).toEqual([]);
}

async function openSession(browser: Browser, stack: Stack): Promise<Session> {
  const context = await browser.newContext({ acceptDownloads: true });
  context.setDefaultTimeout(ACTION_TIMEOUT);
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  const calls: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => {
    consoleErrors.push(`uncaught: ${error.message}`);
  });
  page.on('request', (request: PageRequest) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/filetto/api/')) calls.push(`${request.method()} ${url.pathname.slice('/filetto'.length)}${url.search}`);
  });
  const response = await page.goto(`${stack.origin}/filetto/`);
  expect(response?.headers()['content-security-policy'] ?? '').toContain("default-src 'self'");
  await searchboxOf(page).waitFor();
  return { stack, context, page, consoleErrors, calls };
}

/** In these files, every document is found in one place */
async function search(page: Page, query: string, count: number): Promise<void> {
  await searchboxOf(page).fill(query);
  await searchButtonOf(page).click();
  await expect.poll(() => visibleTexts(page, 'status'), WAIT).toEqual([`${count} つの文書、${count} か所`]);
  await expect.poll(() => hitsOf(page).count(), WAIT).toBe(count);
}

/** The place is shown: the region has the heading, the heading has the focus, and the button is the pressed one */
async function expectShown(page: Page, button: Locator, heading: string): Promise<void> {
  await expect.poll(() => headingOf(page, heading).count(), WAIT).toBe(1);
  expect(await regionOf(page).isVisible()).toBe(true);
  await expect.poll(() => isFocused(headingOf(page, heading)), WAIT).toBe(true);
  await expect.poll(() => button.getAttribute('aria-pressed'), WAIT).toBe('true');
  expect(await hitListOf(page).locator('[aria-pressed="true"]').count()).toBe(1);
}

interface Extent {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

interface Drawing {
  readonly width: number;
  readonly height: number;
  readonly viewBox: readonly number[];
  /** The pixels of the color, in pixels of the canvas; null while there is none */
  readonly painted: Readonly<Record<Color, Extent | null>>;
  /** The frames, in the units of the viewBox */
  readonly frames: readonly Extent[];
  /** How far the edges of the svg are from the edges of the canvas on the screen (CSS pixels) */
  readonly misplaced: number;
}

async function drawingOf(page: Page, name: string): Promise<Drawing | null> {
  const image = regionOf(page).getByRole('img', { name, exact: true });
  if ((await image.count()) !== 1 || (await regionOf(page).locator('canvas').count()) !== 1) return null;
  return await regionOf(page).evaluate((region) => {
    const canvas = region.querySelector('canvas');
    const polygons = [...region.querySelectorAll<SVGPolygonElement>('svg polygon.mark-area')];
    const svg = polygons[0]?.ownerSVGElement;
    const context = canvas?.getContext('2d');
    if (!canvas || !svg || !context || canvas.width === 0 || canvas.height === 0) return null;
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const extentOf = (matches: (r: number, g: number, b: number) => boolean) => {
      const extent = { left: Infinity, top: Infinity, right: -1, bottom: -1 };
      for (let y = 0; y < canvas.height; y += 1) {
        for (let x = 0; x < canvas.width; x += 1) {
          const at = (y * canvas.width + x) * 4;
          if ((data[at + 3] ?? 0) < 200 || !matches(data[at] ?? 0, data[at + 1] ?? 0, data[at + 2] ?? 0)) continue;
          extent.left = Math.min(extent.left, x);
          extent.top = Math.min(extent.top, y);
          extent.right = Math.max(extent.right, x + 1);
          extent.bottom = Math.max(extent.bottom, y + 1);
        }
      }
      return extent.right < 0 ? null : extent;
    };
    const frames = polygons.map((polygon) => {
      const points = Array.from({ length: polygon.points.numberOfItems }, (_, index) => polygon.points.getItem(index));
      const xs = points.map((point) => point.x);
      const ys = points.map((point) => point.y);
      return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
    });
    const [a, b] = [canvas.getBoundingClientRect(), svg.getBoundingClientRect()];
    const { x, y, width, height } = svg.viewBox.baseVal;
    return {
      width: canvas.width,
      height: canvas.height,
      viewBox: [x, y, width, height],
      painted: { red: extentOf((r, g, blue) => r > 180 && g < 90 && blue < 90), blue: extentOf((r, g, blue) => r < 90 && g < 90 && blue > 180) },
      frames,
      misplaced: Math.max(Math.abs(a.left - b.left), Math.abs(a.top - b.top), Math.abs(a.right - b.right), Math.abs(a.bottom - b.bottom)),
    };
  });
}

/**
 * Waits for the drawing, and checks that each frame surrounds its painted rectangle closely and that the svg lies on the canvas.
 * originalWidth is the width of the page or of the image as it is shown (after the turn), in units of the original
 */
async function expectFramed(page: Page, name: string, colors: readonly Color[], originalWidth: number): Promise<Drawing> {
  await expect.poll(async () => (await drawingOf(page, name))?.painted[colors[0] as Color] ?? null, WAIT).not.toBeNull();
  const drawing = await drawingOf(page, name);
  if (drawing === null) throw new Error('canvas が消えました');
  expect(drawing.viewBox).toEqual([0, 0, drawing.width, drawing.height]);
  expect(drawing.misplaced).toBeLessThanOrEqual(2);
  expect(drawing.frames).toHaveLength(colors.length);
  const unit = originalWidth / drawing.width;
  colors.forEach((color, index) => {
    const painted = drawing.painted[color];
    const frame = drawing.frames[index];
    if (painted === null || frame === undefined) throw new Error(`${color} の四角か枠が在りません`);
    const outside = [painted.left - frame.left, painted.top - frame.top, frame.right - painted.right, frame.bottom - painted.bottom].map((pixels) => pixels * unit);
    const label = `${color}: 塗った範囲 ${JSON.stringify(painted)} と枠 ${JSON.stringify(frame)}`;
    expect(Math.max(...outside), label).toBeLessThanOrEqual(MARGIN);
    expect(Math.min(...outside), label).toBeGreaterThanOrEqual(-TOLERANCE);
    // The margin is the same on the opposite sides
    const [left = 0, top = 0, right = 0, bottom = 0] = outside;
    expect(Math.max(Math.abs(left - right), Math.abs(top - bottom)) / 2, label).toBeLessThanOrEqual(TOLERANCE);
  });
  return drawing;
}

/** Where the painted rectangle is on the canvas, as rounded percentages (left, top, right, bottom) */
function percentages(drawing: Drawing): number[] {
  const red = drawing.painted.red;
  if (red === null) throw new Error('赤い四角が在りません');
  return [red.left / drawing.width, red.top / drawing.height, red.right / drawing.width, red.bottom / drawing.height].map((ratio) => Math.round(ratio * 100));
}

function expectNear(actual: readonly number[], expected: readonly number[], margin: number): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((value, index) => expect(Math.abs(value - (expected[index] as number)), `${JSON.stringify(actual)} と ${JSON.stringify(expected)}`).toBeLessThanOrEqual(margin));
}

/** Tab until the target has the focus (keyboard only) */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let pressed = 0; pressed < MAX_TABS; pressed += 1) {
    if ((await target.count()) === 1 && (await isFocused(target))) return;
    await page.keyboard.press('Tab');
  }
  expect(await isFocused(target), 'Tab で届きません').toBe(true);
}

/** Holds the answers to the requests whose URL matches until `release` */
async function holdRequests(page: Page, pattern: RegExp): Promise<{ held: () => number; release: () => Promise<void> }> {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const finished: Promise<void>[] = [];
  await page.route(pattern, (route) => {
    const done = opened.then(() => route.continue()).catch(() => undefined); // the page may have given the request up
    finished.push(done);
    return done;
  });
  return {
    held: () => finished.length,
    release: async () => {
      open();
      await Promise.all(finished);
    },
  };
}

let uiDir = '';
let siteDir = '';
/** The server with the documents, shared by every browser */
let shared: Stack | undefined;
/** The server that does not take documents in: the search answers 503 */
let withoutSearch: Stack | undefined;

const envOf = (): Record<string, string> => ({ FILETTO_UI_PATH: uiDir, FILETTO_CHUNK_CHARACTERS: String(CHUNK), FILETTO_CHUNK_OVERLAP_CHARACTERS: '0' });

beforeAll(async () => {
  uiDir = await buildHost(WEB_DIR, []);
  siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-e2e-empty-site-'));
  fs.writeFileSync(path.join(siteDir, 'index.html'), '');
  const stack = await startStack({ siteDir, files: FILES, env: envOf(), ingestion: { parts: fakeParts(), scanIntervalMs: 100 } });
  shared = stack;
  withoutSearch = await startStack({ siteDir, env: envOf() });
  // Everything is taken in: nothing waits, and the last word is found
  await vi.waitFor(
    async () => {
      const { pending, failed, hits } = await apiSearch(stack, 'common');
      expect({ pending, failed, hits: hits.length }).toEqual({ pending: 0, failed: 0, hits: 5 });
    },
    { timeout: 60_000, interval: 50 },
  );
}, SETUP_TIMEOUT);

afterAll(async () => {
  await shared?.close();
  await withoutSearch?.close();
  for (const directory of [uiDir, siteDir]) {
    if (directory !== '') fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}, SETUP_TIMEOUT);

describe.each(BROWSERS)('参照実装の検索と該当箇所 × $engine', ({ engine, type }) => {
  let browser: Browser;
  let stack: Stack;
  let session: Session;
  let page: Page;

  /** Leaves the page of the shared server, and opens the one of another server */
  async function reopen(other: Stack): Promise<void> {
    await session.context.close();
    session = await openSession(browser, other);
    page = session.page;
  }

  beforeAll(async () => {
    browser = await type.launch();
    if (shared === undefined) throw new Error('サーバーが起動していません');
    stack = shared;
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await browser?.close();
  });

  beforeEach(async () => {
    session = await openSession(browser, stack);
    page = session.page;
  }, SETUP_TIMEOUT);

  afterEach(async () => {
    await session?.context.close();
  });

  it(
    `F-003/AC-39 ${engine}: 最初の画面はファイルの一覧で検索欄も在り、入力の途中では要求を送らず、Enter とボタンで 1 回ずつ検索し、件数・0 件を知らせる`,
    async () => {
      await expect.poll(() => itemsOf(page).isVisible(), WAIT).toBe(true);
      expect(await searchboxOf(page).isVisible()).toBe(true);
      expect(await searchButtonOf(page).isVisible()).toBe(true);
      expect(await page.getByRole('button', { name: 'ごみ箱', exact: true }).isVisible()).toBe(true);
      expect(await hitListOf(page).isVisible()).toBe(false);
      expect(await regionOf(page).isVisible()).toBe(false);

      await searchboxOf(page).click();
      await page.keyboard.type('common', { delay: 30 });
      await page.waitForTimeout(QUIET_MS);
      expect(callsTo(session, SEARCHES)).toEqual([]);

      await page.keyboard.press('Enter');
      await expect.poll(() => visibleTexts(page, 'status'), WAIT).toEqual(['5 つの文書、5 か所']);
      expect(await hitsOf(page).count()).toBe(5);
      // The hits stand in the place of the items
      expect(await itemsOf(page).isVisible()).toBe(false);
      expect(callsTo(session, SEARCHES)).toEqual(['GET /api/search?q=common&include=match']);

      await searchboxOf(page).fill('nosuchword');
      await searchButtonOf(page).click();
      await expect.poll(() => visibleTexts(page, 'status'), WAIT).toEqual(['「nosuchword」は見つかりませんでした']);
      expect(await hitsOf(page).count()).toBe(0);
      expect(callsTo(session, SEARCHES)).toHaveLength(2);
      // Everything is searchable, so nothing is said about files that are not
      expect(await page.getByText('まだ検索できないファイルが').filter({ visible: true }).count()).toBe(0);
      expect(await visibleTexts(page, 'alert')).toEqual([]);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-003/AC-39 F-003/AC-50 F-003/AC-40 ${engine}: PDF の抜粋を選ぶと、そのページと 2 つの枠が塗った四角に重なって出て、候補の一覧が残り、表示の記録が 1 回送られる`,
    async () => {
      const { id, revision } = await onlyHit(stack, 'planword');
      const viewsBefore = recordedViews(stack, id).count;
      await search(page, 'common', 5);
      const before = (await hitsOf(page).allInnerTexts()).map(squeeze);
      expect((await apiSearch(stack, 'common')).hits.map((hit) => hit.files[0]?.path)).toEqual(
        before.map((text) => /docs\/\S+?\.(?:pdf|png|xlsx|pptx|docx)/.exec(text)?.[0]),
      );
      expect(await hitOf(page, 'docs/plan.pdf').innerText()).toContain('1ページ');
      const excerpt = excerptOf(page, 'planword');
      expect(await excerpt.getAttribute('aria-pressed')).toBe('false');

      await excerpt.click();

      const heading = 'plan.pdf の1ページ';
      await expectShown(page, excerpt, heading);
      const drawing = await expectFramed(page, heading, ['red', 'blue'], 200);
      // The upright page: x 40-140 of 200, and y 70-100 of 300 from the top
      expect(drawing.height).toBeGreaterThan(drawing.width);
      expectNear(percentages(drawing), [20, 23, 70, 33], 1);
      expect((await hitsOf(page).allInnerTexts()).map(squeeze)).toEqual(before);
      expect(await hitsOf(page).first().isVisible()).toBe(true);
      expect(await saveOf(page).getAttribute('href')).toContain(`api/documents/${id}/content?revision=${revision}`);

      await expect.poll(() => callsTo(session, VIEWS), WAIT).toEqual([`POST /api/documents/${id}/views`]);
      await page.waitForTimeout(QUIET_MS);
      expect(callsTo(session, VIEWS)).toHaveLength(1);
      const recorded = recordedViews(stack, id);
      expect(recorded.count).toBe(viewsBefore + 1);
      expect(Math.abs(Date.now() - Date.parse(recorded.times.at(-1) ?? ''))).toBeLessThan(60_000);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-003/AC-50 ${engine}: 向きの付いた PDF のページ(/Rotate 90)は、向きを当てて描かれ、枠が塗った四角に重なる`,
    async () => {
      await search(page, 'turnedword', 1);
      await excerptOf(page, 'turnedword').click();

      const heading = 'turned.pdf の2ページ';
      await expectShown(page, excerptOf(page, 'turnedword'), heading);
      const drawing = await expectFramed(page, heading, ['red'], 300);
      // Turned clockwise: the bottom of the page is on the left. y 210-240 of 300 goes to x, and x 20-120 of 200 goes to y
      expect(drawing.width).toBeGreaterThan(drawing.height);
      expectNear(percentages(drawing), [70, 10, 80, 60], 1);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-003/AC-50 ${engine}: 左下が (0, 0) でない PDF のページでも、枠が塗った四角に重なる`,
    async () => {
      await search(page, 'shiftedword', 1);
      await excerptOf(page, 'shiftedword').click();

      const drawing = await expectFramed(page, 'shifted.pdf の1ページ', ['red'], 200);
      expectNear(percentages(drawing), [10, 17, 50, 27], 1);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-003/AC-50 ${engine}: 該当箇所が 2 ページにまたがるとき、最初のページを描き、そのページの場所だけを枠で囲む`,
    async () => {
      await search(page, 'acrossword', 1);
      await excerptOf(page, 'acrossword').click();

      await expectFramed(page, 'across.pdf の1ページ', ['red'], 200);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-003/AC-50 ${engine}: 画像の抜粋を選ぶと、その画像が描かれ、枠が塗った四角に重なる`,
    async () => {
      await search(page, 'photoword', 1);
      expect(await hitOf(page, 'docs/photo.png').innerText()).toContain('画像の中');
      await excerptOf(page, 'photoword').click();

      const heading = 'photo.png の画像の中';
      await expectShown(page, excerptOf(page, 'photoword'), heading);
      const drawing = await expectFramed(page, heading, ['red'], 320);
      expectNear(percentages(drawing), [19, 17, 69, 39], 1);
      await expect.poll(() => callsTo(session, VIEWS).length, WAIT).toBe(1);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  /** Selects the only hit of the picture, and returns what is drawn. The size of the canvas is the one of the picture as it is seen */
  async function drawPhoto(name: string, seen: { readonly width: number; readonly height: number }): Promise<Drawing> {
    const word = name.replace(/\..*$/, '');
    await search(page, word, 1);
    await excerptOf(page, word).click();
    const drawing = await expectFramed(page, `${name} の画像の中`, ['red'], seen.width);
    expect({ name, width: drawing.width, height: drawing.height }).toEqual({ name, ...seen });
    return drawing;
  }

  it.each(SEEN)(
    `F-003/AC-50 ${engine}: EXIF の向き $orientation($label)の写真は、II でも MM でも、見せる向きに描かれ、枠が塗った四角に重なる`,
    async ({ orientation, at }) => {
      const seen = orientation >= 5 ? { width: PHOTO.height, height: PHOTO.width } : PHOTO;
      const corners = [at(PHOTO_BOX[0], PHOTO_BOX[1]), at(PHOTO_BOX[2], PHOTO_BOX[3])] as const;
      const expected = [
        Math.min(corners[0][0], corners[1][0]) / seen.width,
        Math.min(corners[0][1], corners[1][1]) / seen.height,
        Math.max(corners[0][0], corners[1][0]) / seen.width,
        Math.max(corners[0][1], corners[1][1]) / seen.height,
      ].map((ratio) => Math.round(ratio * 100));
      for (const order of ORDERS) expectNear(percentages(await drawPhoto(orientedName(order, orientation), seen)), expected, 1);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it.each(UPRIGHT)(
    `F-003/AC-50 ${engine}: $what は、そのままの向きで描かれ、枠が塗った四角に重なる`,
    async ({ name }) => {
      expectNear(percentages(await drawPhoto(name, PHOTO)), [10, 9, 40, 36], 1);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-003/AC-50 ${engine}: 向きの後で IFD が切れた JPEG でも、絵が出て、枠が塗った四角に重なる`,
    async () => {
      const word = HALF_BROKEN.replace('.jpg', '');
      const heading = `${HALF_BROKEN} の画像の中`;
      await search(page, word, 1);
      await excerptOf(page, word).click();
      await expect.poll(async () => (await drawingOf(page, heading))?.painted.red ?? null, WAIT).not.toBeNull();
      const drawn = await drawingOf(page, heading);
      await expectFramed(page, heading, ['red'], (drawn?.width ?? 0) > (drawn?.height ?? 0) ? PHOTO.width : PHOTO.height);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it.each([
    { kind: '表', file: 'sales.xlsx', word: 'sheetword', place: 'シート「売上」の12行目', parts: SHEET_PARTS },
    { kind: 'スライド', file: 'talk.pptx', word: 'slideword', place: 'スライド2', parts: SLIDE_PARTS },
    { kind: '段落', file: 'letter.docx', word: 'orderword', place: '2番目の段落', parts: ORDER_PARTS },
  ])(
    `F-003/AC-50 F-003/AC-40 ${engine}: $kind($file)の抜粋を選ぶと、位置の名前と、前後の文に挟まれて印の付いた該当部分と、原本を保存するリンクが出る`,
    async ({ file, word, place, parts }) => {
      const { id } = await onlyHit(stack, word);
      await search(page, word, 1);
      expect(await hitOf(page, `docs/${file}`).innerText()).toContain(place);

      await excerptOf(page, word).click();

      await expectShown(page, excerptOf(page, word), `${file} の${place}`);
      await expect.poll(() => markOf(page).count(), WAIT).toBe(1);
      expect(squeeze((await markOf(page).textContent()) ?? '')).toBe(parts[1]);
      const text = squeeze((await regionOf(page).textContent()) ?? '');
      const at = parts.map((expected) => text.indexOf(expected));
      expect(at.every((index) => index >= 0)).toBe(true);
      expect(at).toEqual([...at].sort((a, b) => a - b));
      expect(await regionOf(page).locator('canvas').count()).toBe(0);

      // The link gives the bytes of the original
      const [download] = await Promise.all([page.waitForEvent('download'), saveOf(page).click()]);
      // The WebKit of Playwright on Windows does not read `filename*` of Content-Disposition, so it cannot tell the name
      if (engine !== 'webkit') expect(download.suggestedFilename()).toBe(file);
      expect(fs.readFileSync(await download.path())).toEqual(fs.readFileSync(sourcePath(stack, `docs/${file}`)));
      await expect.poll(() => callsTo(session, VIEWS), WAIT).toEqual([`POST /api/documents/${id}/views`]);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-003/AC-39 ${engine}: 付記のボタンを選ぶと、抜粋の場所ではなく、付記の場所が出る`,
    async () => {
      const message = 'names.docx の3番目の段落に、私が日本語の字へ直せなかった字が残っています';
      await search(page, 'noteword', 1);
      const note = hitsOf(page).getByRole('button', { name: message, exact: true });
      expect(await note.isEnabled()).toBe(true);

      await note.click();

      await expectShown(page, note, 'names.docx の3番目の段落');
      await expect.poll(async () => squeeze((await markOf(page).allTextContents()).join('|')), WAIT).toBe(NOTE_PARTS[2]);

      await excerptOf(page, 'noteword').click();

      await expectShown(page, excerptOf(page, 'noteword'), 'names.docx の1番目の段落');
      await expect.poll(async () => squeeze((await markOf(page).allTextContents()).join('|')), WAIT).toBe(NOTE_PARTS[0]);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it.each([
    { word: 'lostword', file: 'docs/lost.txt', message: 'lost.txtに、私が日本語の字へ直せなかった字が残っています' },
    { word: 'scanword', file: 'docs/scan.png', message: 'scan.pngの文字を、私は読み取れませんでした' },
  ])(
    `F-003/AC-38 F-003/AC-39 ${engine}: 位置の分からない抜粋と付記($file)は、選べず、「場所は分かりません」が出る`,
    async ({ word, file, message }) => {
      await search(page, word, 1);

      const excerpt = excerptOf(page, word);
      const note = hitsOf(page).getByRole('button', { name: message, exact: true });
      expect(await excerpt.count()).toBe(1);
      expect(await note.count()).toBe(1);
      expect(await excerpt.isDisabled()).toBe(true);
      expect(await note.isDisabled()).toBe(true);
      expect(await hitOf(page, file).innerText()).toContain('場所は分かりません');

      await excerpt.click({ force: true });
      await note.click({ force: true });
      await page.waitForTimeout(QUIET_MS);
      expect(await regionOf(page).isVisible()).toBe(false);
      expect(callsTo(session, /^\w+ \/api\/documents\//)).toEqual([]);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it.each([
    { ending: 'changed.txt', what: '内容が変わった文字の形式', message: '検索した後に、ファイルの内容が変わりました', code: 409, place: '1番目の段落' },
    { ending: 'missing.txt', what: '無くなった文字の形式', message: '検索した後に、ファイルが無くなりました', code: 404, place: '1番目の段落' },
    { ending: 'changed.pdf', what: '内容が変わった PDF', message: '検索した後に、ファイルの内容が変わりました', code: 409, place: '1ページ' },
    { ending: 'missing.pdf', what: '無くなった PDF', message: '検索した後に、ファイルが無くなりました', code: 404, place: '1ページ' },
  ] as const)(
    `F-003/AC-49 F-003/AC-40 ${engine}: 検索した後に $what は、該当箇所の代わりにそのことが出て、「原本を保存」が隠れ、表示の記録を送らない`,
    async ({ ending, message, code, place }) => {
      const word = wordOf(engine, ending);
      const name = `${engine}-${ending}`;
      const found = await onlyHit(stack, word);
      await search(page, word, 1);
      if (code === 409) fs.writeFileSync(sourcePath(stack, name), 'これは、書き換えた後の内容です');
      else fs.rmSync(sourcePath(stack, name), { force: true, maxRetries: 10, retryDelay: 100 });
      // The server answers so by now (for the text, the scan has seen the change)
      const what = ending.endsWith('.pdf') ? 'content' : 'text';
      await expect.poll(async () => (await fetch(`${stack.apiOrigin}/api/documents/${found.id}/${what}?revision=${found.revision}`)).status, WAIT).toBe(code);

      await excerptOf(page, word).click();

      await expect.poll(() => regionOf(page).isVisible(), WAIT).toBe(true);
      await expect.poll(async () => squeeze(await regionOf(page).innerText()), WAIT).toContain(message);
      expect(await headingOf(page, `${name} の${place}`).count()).toBe(1);
      expect(await regionOf(page).locator('mark:visible, canvas:visible').count()).toBe(0);
      expect(await hitsOf(page).count()).toBe(1);
      await page.waitForTimeout(QUIET_MS);
      expect(callsTo(session, VIEWS)).toEqual([]);
      // The 409 or the 404 is the only failure the console may report
      expectQuiet(session, { ignoreFailedResources: true });
      expect(await saveOf(page).count(), `「原本を保存」が見えています: ${squeeze(await regionOf(page).innerText())}`).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-003/AC-39 F-003/AC-40 ${engine}: 続けて別の候補を選ぶと、遅れて届いた前の候補ではなく、最後に選んだものだけが出て、記録もそれだけ`,
    async () => {
      const ids = { sheet: (await onlyHit(stack, 'sheetword')).id, pdf: (await onlyHit(stack, 'planword')).id, photo: (await onlyHit(stack, 'photoword')).id };
      await search(page, 'common', 5);
      const held = await holdRequests(page, new RegExp(`/api/documents/(${ids.sheet}/text|${ids.pdf}/content)`));

      await excerptOf(page, 'sheetword').click();
      await expect.poll(() => held.held(), WAIT).toBe(1);
      await excerptOf(page, 'planword').click();
      await expect.poll(() => held.held(), WAIT).toBe(2);
      await excerptOf(page, 'photoword').click();
      const heading = 'photo.png の画像の中';
      await expectFramed(page, heading, ['red'], 320);

      await held.release();
      await page.waitForTimeout(QUIET_MS);

      await expectShown(page, excerptOf(page, 'photoword'), heading);
      const drawing = await expectFramed(page, heading, ['red'], 320);
      expect(drawing.width).toBeGreaterThan(drawing.height);
      expect(await markOf(page).count()).toBe(0);
      expect(callsTo(session, VIEWS)).toEqual([`POST /api/documents/${ids.photo}/views`]);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-003/AC-51 F-003/AC-39 ${engine}: キーボードだけで、検索し、抜粋を選んで該当箇所を表示し、Esc と「閉じる」で閉じると、選んだボタンへフォーカスが戻る`,
    async () => {
      await tabTo(page, searchboxOf(page));
      await page.keyboard.type('orderword');
      await page.keyboard.press('Enter');
      await expect.poll(() => visibleTexts(page, 'status'), WAIT).toEqual(['1 つの文書、1 か所']);

      const excerpt = excerptOf(page, 'orderword');
      const heading = 'letter.docx の2番目の段落';
      await tabTo(page, excerpt);
      await page.keyboard.press('Enter');
      await expectShown(page, excerpt, heading);
      await expect.poll(async () => squeeze((await markOf(page).allTextContents()).join('|')), WAIT).toBe(ORDER_PARTS[1]);

      await page.keyboard.press('Escape');
      await expect.poll(() => regionOf(page).isVisible(), WAIT).toBe(false);
      await expect.poll(() => isFocused(excerpt), WAIT).toBe(true);
      expect(await excerpt.getAttribute('aria-pressed')).toBe('false');
      expect(await hitsOf(page).count()).toBe(1);

      await page.keyboard.press('Enter');
      await expectShown(page, excerpt, heading);
      await tabTo(page, closeOf(page));
      await page.keyboard.press('Enter');
      await expect.poll(() => regionOf(page).isVisible(), WAIT).toBe(false);
      await expect.poll(() => isFocused(excerpt), WAIT).toBe(true);

      // Shown twice, so reported twice
      await expect.poll(() => callsTo(session, VIEWS).length, WAIT).toBe(2);
      expectQuiet(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-003/AC-39 ${engine}: まだ検索できないファイル(未処理と失敗)の件数・パス・理由が候補の上に出て、検索をやり直すまで変わらず、0 件になると出ない`,
    async () => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const own = await startStack({
        siteDir,
        files: { 'docs/letter.docx': 'letter', 'docs/broken.docx': 'broken' },
        env: envOf(),
        ingestion: { parts: fakeParts({ name: 'waiting.txt', released }), scanIntervalMs: 100 },
      });
      try {
        const counts = async (): Promise<number[]> => {
          const { pending, failed, hits } = await apiSearch(own, 'orderword');
          return [pending, failed, hits.length];
        };
        await expect.poll(counts, WAIT).toEqual([0, 1, 1]);
        fs.writeFileSync(sourcePath(own, 'docs/waiting.txt'), 'waitingword');
        await expect.poll(counts, WAIT).toEqual([1, 1, 1]);
        await reopen(own);
        await search(page, 'orderword', 1);

        const summary = page.locator('summary').filter({ hasText: 'まだ検索できないファイルが' });
        expect(squeeze(await summary.innerText())).toBe('まだ検索できないファイルが 2 件あります');
        const [above, list] = [await summary.boundingBox(), await hitsOf(page).first().boundingBox()];
        expect((above?.y ?? Infinity) + (above?.height ?? 0)).toBeLessThanOrEqual(list?.y ?? 0);
        expect(await page.getByText('docs/broken.docx').isVisible()).toBe(false);

        await summary.click();
        const details = page.locator('details').filter({ has: summary });
        await expect.poll(() => details.getByText('docs/broken.docx').isVisible(), WAIT).toBe(true);
        expect(await details.getByText('docs/waiting.txt').isVisible()).toBe(true);
        // A reason stands by each path: more than the summary and the path
        const rows = (await details.getByRole('listitem').allInnerTexts()).map(squeeze);
        expect(rows).toHaveLength(2);
        for (const file of ['docs/broken.docx', 'docs/waiting.txt']) {
          const row = rows.find((text) => text.includes(file)) ?? '';
          expect(row.replace(file, '').trim(), `${file} の理由`).not.toBe('');
        }

        release();
        fs.rmSync(sourcePath(own, 'docs/broken.docx'), { force: true, maxRetries: 10, retryDelay: 100 });
        await expect.poll(counts, WAIT).toEqual([0, 0, 1]);
        expect(squeeze(await summary.innerText())).toBe('まだ検索できないファイルが 2 件あります');

        await searchButtonOf(page).click();
        await expect.poll(() => page.getByText('まだ検索できないファイルが').filter({ visible: true }).count(), WAIT).toBe(0);
        expect(await hitsOf(page).count()).toBe(1);
        expectQuiet(session);
      } finally {
        release();
        await own.close();
      }
    },
    TEST_TIMEOUT,
  );

  it(
    `F-003/AC-39 ${engine}: 検索を使えないときと、サーバーに接続できないときは、そのことを知らせる(role=alert)`,
    async () => {
      if (withoutSearch === undefined) throw new Error('サーバーが起動していません');
      await reopen(withoutSearch);
      await searchboxOf(page).fill('common');
      await searchButtonOf(page).click();
      await expect.poll(() => visibleTexts(page, 'alert'), WAIT).toEqual(['いまは検索できません']);
      expect(await hitsOf(page).count()).toBe(0);

      await page.route(/\/api\/search\?/, (route) => route.abort());
      await searchButtonOf(page).click();
      await expect.poll(() => visibleTexts(page, 'alert'), WAIT).toEqual(['サーバーに接続できません']);
    },
    TEST_TIMEOUT,
  );
});
