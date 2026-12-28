import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  openExtractor,
  type ExtractionResult,
  type Extractor,
  type Position,
  type Segment,
} from '../../src/extract/index.js';

// OCR を使うものは ocr.test.ts に置く。

type Input = Parameters<Extractor['extract']>[0];
type Read = Extract<ExtractionResult, { readonly segments: readonly Segment[] }>;
type Failed = Extract<ExtractionResult, { readonly status: 'failed' }>;
type Cells = Readonly<Record<string, string | number>>;

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CORPUS = path.join(REPO_ROOT, 'docs', 'spikes', 'assets', 'corpus');
const BUNDLED_POSITIONS = path.join(REPO_ROOT, 'config', 'positions.json');
const TIMEOUT_MS = 60_000;
const TEST_TIMEOUT = 60_000;

const corpus = (name: string): Input => ({ name, content: fs.readFileSync(path.join(CORPUS, name)) });
const text = (name: string, content: string): Input => ({ name, content: Buffer.from(content, 'utf8') });

const TXT = text('memo.txt', '契約の期間は三年です。\n見積の提出は月末です。\n');
const CSV = text('stock.csv', '品名,数量\nりんご,12\nみかん,34\n');

/** 形式ごとの小さい文書と、その文書に在ることを確かめた語 */
const DOCUMENTS: ReadonlyArray<readonly [extension: string, input: Input, words: readonly string[]]> = [
  ['.pdf', corpus('kaminokawa-03.pdf'), ['留意事項', '工事担当課']],
  ['.docx', corpus('kochi-01.docx'), ['誓約書', '高知県知事許可']],
  ['.pptx', corpus('mhlw-02.pptx'), ['馬車道', '雇用保険']],
  ['.xlsx', corpus('kochi-02.xlsx'), ['リバーボランティア', '商号又は名称']],
  ['.xls', corpus('inashiki-01.xls'), ['稲敷市長', '商号又は名称']],
  ['.doc', corpus('inashiki-07.doc'), ['工事着手届', '稲敷市長']],
  ['.md', corpus('memo-ja-02.md'), ['プロセス構成書', '安全重要度']],
  ['.txt', TXT, ['契約の期間', '見積の提出']],
  ['.csv', CSV, ['りんご', '34']],
];

/** Builds a zip archive with stored (uncompressed) entries. */
function zip(entries: ReadonlyArray<readonly [name: string, content: string]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [entryName, content] of entries) {
    const name = Buffer.from(entryName, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Builds a minimal workbook. Cells are keyed by reference ("B3"), listed in row-major order. */
function workbook(sheets: ReadonlyArray<readonly [name: string, cells: Cells]>): Buffer {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006';
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  const sheetXml = (cells: Cells): string => {
    const rows = new Map<string, string[]>();
    for (const [ref, value] of Object.entries(cells)) {
      const row = ref.replace(/\D/g, '');
      const cell =
        typeof value === 'number'
          ? `<c r="${ref}"><v>${value}</v></c>`
          : `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
      rows.set(row, [...(rows.get(row) ?? []), cell]);
    }
    const body = [...rows].map(([row, list]) => `<row r="${row}">${list.join('')}</row>`).join('');
    return `${xml}<worksheet xmlns="${main}"><sheetData>${body}</sheetData></worksheet>`;
  };
  return zip([
    [
      '[Content_Types].xml',
      `${xml}<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${type}.worksheet+xml"/>`).join('')}</Types>`,
    ],
    [
      '_rels/.rels',
      `${xml}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      'xl/workbook.xml',
      `${xml}<workbook xmlns="${main}" xmlns:r="${rel}"><sheets>${sheets.map(([name], i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `${xml}<Relationships xmlns="${pkg}/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
    ],
    ...sheets.map(([, cells], i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(cells)] as const),
  ]);
}

/** PDF へ置く 1 行。x・y は基準線の左端(PDF の座標。原点は左下) */
interface Line {
  readonly x: number;
  readonly y: number;
  readonly text: string;
}

/** Builds a PDF whose text layer has the given ASCII lines at the given coordinates. */
function pdfOf(pages: ReadonlyArray<readonly Line[]>, fontSize: number): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  pages.forEach((lines, i) => {
    const stream = lines
      .map((line) => `BT /F1 ${fontSize} Tf ${line.x} ${line.y} Td (${line.text}) Tj ET`)
      .join('\n');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  });
  let body = '%PDF-1.4\n';
  let table = '0000000000 65535 f \n';
  objects.forEach((object, i) => {
    table += `${String(body.length).padStart(10, '0')} 00000 n \n`;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const size = objects.length + 1;
  return Buffer.from(
    `${body}xref\n0 ${size}\n${table}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`,
    'latin1',
  );
}

/** Builds a one-page PDF whose text layer is the given ASCII line. */
const pdf = (text: string): Buffer => pdfOf([[{ x: 72, y: 720, text }]], 6);

function expectRead(result: ExtractionResult, status: 'ok' | 'unreadable' = 'ok'): Read {
  expect(result, JSON.stringify(result).slice(0, 300)).toMatchObject({ status });
  return result as Read;
}

function expectFailed(result: ExtractionResult): Failed {
  expect(result.status).toBe('failed');
  expect(result).not.toHaveProperty('segments');
  return result as Failed;
}

const joined = (read: Read): string => read.segments.map((segment) => segment.text).join('');

function positionsOf(read: Read): Position[] {
  return read.segments.flatMap((segment) => (segment.position === null ? [] : [segment.position]));
}

const isNumbers = (value: unknown, length: number): boolean =>
  Array.isArray(value) && value.length === length && value.every((n) => Number.isFinite(n));
const isFrom = (value: unknown, minimum: number): boolean => Number.isInteger(value) && (value as number) >= minimum;

/** 位置の表現ごとの、欄がそろっていることの検査 */
const COMPLETE: Readonly<Record<string, (position: Position) => boolean>> = {
  'page-box': (p) => isFrom(p['page'], 1) && isNumbers(p['box'], 4),
  'sheet-cell': (p) =>
    typeof p['sheet'] === 'string' &&
    p['sheet'] !== '' &&
    isFrom(p['row'], 1) &&
    Array.isArray(p['columns']) &&
    p['columns'].length > 0 &&
    p['columns'].every((column) => isFrom(column, 1)),
  slide: (p) => isFrom(p['slide'], 1),
  ordinal: (p) => isFrom(p['index'], 0),
};

function expectPositions(read: Read, kind: string): void {
  const incomplete = positionsOf(read).filter((p) => p.kind !== kind || COMPLETE[kind]?.(p) !== true);
  expect(incomplete).toEqual([]);
}

async function waitUntil(condition: () => boolean, what: string, limitMs = 20_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await delay(20);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('文書の抽出(openExtractor)', { timeout: TEST_TIMEOUT }, () => {
  let extractor: Extractor;

  beforeAll(() => {
    extractor = openExtractor({ concurrency: 1, timeoutMs: TIMEOUT_MS });
  });
  afterAll(async () => {
    await extractor?.close();
  });

  describe('文字の抽出', () => {
    it.each(DOCUMENTS)('F-002/AC-7 %s から、文書に在る語を含むテキストを取り出す', async (_extension, input, words) => {
      const read = expectRead(await extractor.extract(input));

      expect(read.segments.length).toBeGreaterThan(0);
      for (const word of words) expect(joined(read)).toContain(word);
      expect(read.durationMs).toBeGreaterThanOrEqual(0);
    });

    it.each(DOCUMENTS)('F-002/AC-7 %s は、拡張子が大文字でも同じ結果になる', async (extension, input) => {
      const name = `${path.basename(input.name, extension)}${extension.toUpperCase()}`;

      const lower = expectRead(await extractor.extract(input));
      const upper = expectRead(await extractor.extract({ name, content: input.content }));

      expect(upper.segments).toEqual(lower.segments);
    });

    it('F-002/AC-7 versions は、抽出に使った Xberg の版を持つ', () => {
      expect(extractor.versions['extractor']).toBe('xberg 1.5.5');
    });
  });

  describe('原本内の位置', () => {
    it.each([
      ['.pdf', 'page-box', corpus('kakei-02.pdf')],
      ['.pptx', 'slide', corpus('mhlw-02.pptx')],
      ['.xlsx', 'sheet-cell', corpus('kochi-02.xlsx')],
      ['.docx', 'ordinal', corpus('kochi-01.docx')],
      ['.doc', 'ordinal', corpus('inashiki-07.doc')],
      ['.md', 'ordinal', corpus('memo-ja-02.md')],
      ['.txt', 'ordinal', TXT],
      ['.csv', 'ordinal', CSV],
    ] as const)('F-002/AC-29 F-002/AC-30 %s の位置は %s で、欄がそろっている', async (_extension, kind, input) => {
      const read = expectRead(await extractor.extract(input));

      expect(positionsOf(read).length).toBeGreaterThan(0);
      expectPositions(read, kind);
    });

    it('F-002/AC-30 PDF の位置のページ番号は、その文が在るページ(1 始まり)', async () => {
      const read = expectRead(await extractor.extract(corpus('kakei-02.pdf')));
      const pagesOf = (word: string): unknown[] => [
        ...new Set(
          read.segments.filter((s) => s.text.includes(word) && s.position !== null).map((s) => s.position?.['page']),
        ),
      ];

      expect(pagesOf('うるう年であった前年')).toEqual([5]);
      expect(pagesOf('審査発表係')).toEqual([24]);
    });

    it('F-002/AC-30 PowerPoint の位置のスライド番号は、その文が在るスライド(1 始まり)', async () => {
      const read = expectRead(await extractor.extract(corpus('mhlw-02.pptx')));
      const slidesOf = (word: string): unknown[] => [
        ...new Set(read.segments.filter((s) => s.text.includes(word)).map((s) => s.position?.['slide'])),
      ];

      expect(slidesOf('馬車道')).toEqual([1]);
      expect(slidesOf('入力してください')).toEqual([2]);
    });

    it.each([
      ['.docx', corpus('kochi-01.docx')],
      ['.doc', corpus('inashiki-07.doc')],
      ['.md', corpus('memo-ja-02.md')],
    ] as const)('F-002/AC-30 %s の通し番号は、重ならずに増えていく', async (_extension, input) => {
      const read = expectRead(await extractor.extract(input));
      const indexes = positionsOf(read).map((p) => p['index'] as number);

      expect(indexes.length).toBeGreaterThan(1);
      expect(indexes).toEqual([...new Set(indexes)].sort((a, b) => a - b));
    });

    it.each([
      ['.pdf', 'page-box', corpus('kaminokawa-03.pdf')],
      ['.xls', 'sheet-cell', corpus('inashiki-01.xls')],
    ] as const)(
      'F-002/AC-32 %s の各部分の位置は、null か、%s の欄がそろったもののどちらか',
      async (_extension, kind, input) => {
        const read = expectRead(await extractor.extract(input));

        expect(read.segments.filter((segment) => segment.position === undefined)).toEqual([]);
        expectPositions(read, kind);
      },
    );
  });

  describe('テキスト層のある PDF の行', () => {
    type Box = readonly [x0: number, y0: number, x1: number, y1: number];

    // 行の間隔は 16 ポイント(字の大きさは 10 ポイント)で、段落の間は広く空ける。
    const paragraphs: ReadonlyArray<readonly Line[]> = [
      [
        { x: 72, y: 760, text: 'Storage rental agreement between the parties' },
        { x: 72, y: 744, text: 'The warehouse operator keeps every document' },
        { x: 72, y: 728, text: 'for three years after the contract has ended' },
      ],
      [
        { x: 72, y: 640, text: 'Payment is due at the end of each month' },
        { x: 72, y: 624, text: 'and late fees follow the attached schedule' },
      ],
    ];
    const lines = paragraphs.flat();

    async function readPages(...pages: ReadonlyArray<readonly Line[]>): Promise<Read> {
      return expectRead(await extractor.extract({ name: 'lines.pdf', content: pdfOf(pages, 10) }));
    }

    function boxOf(segment: Segment | undefined): Box {
      const box = segment?.position?.['box'];
      expect(isNumbers(box, 4), JSON.stringify(segment)).toBe(true);
      const [x0, y0, x1, y1] = box as Box;
      expect(x0).toBeLessThan(x1);
      expect(y0).toBeLessThan(y1);
      return [x0, y0, x1, y1];
    }

    /** box が line を囲み、others の基準線を含まないこと */
    function expectAround(box: Box, line: Line, others: readonly Line[]): void {
      const [x0, y0, , y1] = box;
      expect(Math.abs(x0 - line.x)).toBeLessThanOrEqual(3);
      expect(line.y).toBeGreaterThanOrEqual(y0 - 3);
      expect(line.y).toBeLessThanOrEqual(y1);
      expect(others.filter((other) => other.y >= y0 && other.y <= y1)).toEqual([]);
    }

    it('F-002/AC-29 1 行が 1 つの部分になり、段落の 2 行目以降だけが continues を持つ', async () => {
      const read = await readPages(lines);

      expect(read.segments.map((segment) => segment.text.trim())).toEqual(lines.map((line) => line.text));
      expect(read.segments.map((segment) => ('continues' in segment ? segment.continues : 'none'))).toEqual(
        paragraphs.flatMap((paragraph) => paragraph.map((_, i) => (i === 0 ? 'none' : true))),
      );
    });

    it('F-002/AC-30 各行の矩形は、置いた座標の行を囲み、ほかの行を含まない', async () => {
      const read = await readPages(lines);

      expect(read.segments).toHaveLength(lines.length);
      lines.forEach((line, i) => {
        expect(read.segments[i]?.position).toMatchObject({ kind: 'page-box', page: 1 });
        expectAround(boxOf(read.segments[i]), line, lines.filter((other) => other !== line));
      });
    });

    it('F-002/AC-30 同じ文字列の行が同じページに 2 つ在るとき、矩形は別々の場所を指す(上の行が先)', async () => {
      const same = 'Signature of the warehouse operator';
      const upper = { x: 72, y: 760, text: same };
      const lower = { x: 200, y: 560, text: same };
      const page = [
        upper,
        { x: 72, y: 700, text: 'Confirmed by both parties on the date below' },
        lower,
        { x: 72, y: 500, text: 'End of the agreement form for this storage' },
      ];

      const found = (await readPages(page)).segments.filter((segment) => segment.text.includes(same));

      expect(found).toHaveLength(2);
      expectAround(boxOf(found[0]), upper, page.filter((line) => line !== upper));
      expectAround(boxOf(found[1]), lower, page.filter((line) => line !== lower));
    });

    it('F-002/AC-30 2 ページの文書で、同じ文字列の行も、それぞれの在るページと場所を指す', async () => {
      const same = 'Signature of the warehouse operator';
      const first = [...lines, { x: 72, y: 500, text: same }];
      const second = [
        { x: 72, y: 760, text: 'Appendix with the fee schedule for storage' },
        { x: 72, y: 300, text: same },
      ];

      const read = await readPages(first, second);

      const expected = [...first.map((line) => ({ line, page: 1 })), ...second.map((line) => ({ line, page: 2 }))];
      expect(read.segments.map((segment) => [segment.text.trim(), segment.position?.['page']])).toEqual(
        expected.map(({ line, page }) => [line.text, page]),
      );
      expected.forEach(({ line }, i) => expectAround(boxOf(read.segments[i]), line, []));
    });

    it('F-002/AC-30 実際の文書の段落の途中の行も、その 1 行だけを囲む', async () => {
      // kakei-02.pdf の 5 ページ。この語の在る行の基準線は y = 747 で、1 つ上の行は y = 766(pdf.js で確かめた)。
      const read = expectRead(await extractor.extract(corpus('kakei-02.pdf')));
      const found = read.segments.filter((segment) => segment.text.includes('うるう年であった前年'));

      expect(found).toHaveLength(1);
      expect(found[0]?.position?.['page']).toBe(5);
      const [, y0, , y1] = boxOf(found[0]);
      expect(y0 - 3).toBeLessThanOrEqual(747);
      expect(y1).toBeGreaterThanOrEqual(747);
      expect(y1).toBeLessThan(766);
    });

    it.each(['kakei-02.pdf', 'kochi-04.pdf', 'kochi-10.pdf', 'kaminokawa-03.pdf'])(
      'F-002/AC-29 %s の各部分は改行を含まず、continues は true か、欄が無いかのどちらか',
      async (name) => {
        const read = expectRead(await extractor.extract(corpus(name)));

        expect(read.segments.filter((segment) => /[\r\n]/.test(segment.text))).toEqual([]);
        expect(read.segments.filter((s) => 'continues' in s && s.continues !== true)).toEqual([]);
        expect(read.segments[0]).not.toHaveProperty('continues');
      },
    );

    it.each([
      ['kochi-05.pdf', 0.95],
      ['kochi-04.pdf', 0.95],
      ['digital-04.pdf', 0.95],
      ['kaminokawa-03.pdf', 0.9],
    ] as const)('F-002/AC-30 %s は、%d 以上の割合の部分が行の高さの矩形を持つ', async (name, ratio) => {
      const read = expectRead(await extractor.extract(corpus(name)));
      const located = read.segments.filter((segment) => segment.position !== null);

      expectPositions(read, 'page-box');
      expect(located.length / read.segments.length).toBeGreaterThanOrEqual(ratio);
      const boxes = located.map((segment) => segment.position?.['box'] as unknown as Box);
      expect(boxes.filter(([x0, y0, x1, y1]) => !(x0 < x1 && y0 < y1))).toEqual([]);
      const heights = boxes.map(([, y0, , y1]) => y1 - y0).sort((a, b) => a - b);
      expect(heights[Math.floor(heights.length / 2)]).toBeLessThanOrEqual(60);
    });
  });

  describe('文字の間の空白', () => {
    const JAPANESE = '[\\u3040-\\u30ff\\u3400-\\u9fff]';
    const count = (content: string, pattern: string): number => content.match(new RegExp(pattern, 'g'))?.length ?? 0;

    it.each([
      ['kochi-04.pdf', ['建設工事', '入札参加資格']],
      ['kochi-09.pdf', ['入札参加資格', '地方自治法']],
      ['kochi-10.pdf', ['業務区分', '空中写真測量']],
    ] as const)('F-002/AC-7 1 字ずつ空白の入る %s の語を、空白なしで取り出す', async (name, words) => {
      const content = joined(expectRead(await extractor.extract(corpus(name))));

      for (const word of words) expect(content).toContain(word);
      const characters = count(content, JAPANESE);
      expect(characters).toBeGreaterThan(1000);
      expect(count(content, `(?<=${JAPANESE}) (?=${JAPANESE})`) / characters).toBeLessThanOrEqual(0.02);
    });

    it('F-002/AC-7 ふつうの日本語の文書に在る空白は残る', async () => {
      const content = joined(expectRead(await extractor.extract(corpus('kaminokawa-03.pdf'))));

      expect(content).toContain('事 箇 所');
    });

    it('F-002/AC-7 英語まじりの文書の、英単語の間の空白は残る', async () => {
      const content = joined(expectRead(await extractor.extract(corpus('kakei-02.pdf'))));

      expect(content).toContain('Nintendo Switch');
      expect(content).toContain('Portal Site of Official Statistics of Japan');
    });
  });

  describe('Excel の行', () => {
    // 1 枚目は A1 から始まり、途中に空の行と空のセルを持つ。2 枚目は B3 から始まる。
    const book = workbook([
      ['在庫', { A1: '品名', B1: '数量', A2: 'りんご', B2: 12, A4: 'みかん', C4: 34 }],
      ['契約一覧', { B3: '契約番号', D3: '期間', B5: 'K-001', D5: '三年' }],
    ]);
    const rows = [
      { sheet: '在庫', row: 1, columns: [1, 2], values: ['品名', '数量'] },
      { sheet: '在庫', row: 2, columns: [1, 2], values: ['りんご', '12'] },
      { sheet: '在庫', row: 4, columns: [1, 3], values: ['みかん', '34'] },
      { sheet: '契約一覧', row: 3, columns: [2, 4], values: ['契約番号', '期間'] },
      { sheet: '契約一覧', row: 5, columns: [2, 4], values: ['K-001', '三年'] },
    ];

    it('F-002/AC-8 F-002/AC-31 1 つの部分が空でない 1 行に当たり、位置は原本のシート名・行番号・列番号', async () => {
      const read = expectRead(await extractor.extract({ name: 'book.xlsx', content: book }));

      expect(read.segments.map((segment) => segment.position)).toEqual(
        rows.map(({ sheet, row, columns }) => ({ kind: 'sheet-cell', sheet, row, columns })),
      );
    });

    it('F-002/AC-8 各行のテキストは、シート名と行番号と、その行の空でないセルの値を含む', async () => {
      const read = expectRead(await extractor.extract({ name: 'book.xlsx', content: book }));

      expect(read.segments).toHaveLength(rows.length);
      rows.forEach(({ sheet, row, values }, i) => {
        const line = read.segments[i]?.text ?? '';
        expect(line).toContain(sheet);
        expect(line).toMatch(new RegExp(`(?<!\\d)${row}(?!\\d)`));
        for (const value of values) expect(line).toContain(value);
      });
    });

    // 抽出の部品は先頭の空の行と列を落とすので、表の添字は実際の番号とずれる。
    // 期待値は、.xlsx は openpyxl で、.xls はセルのレコードの行・列の番号で確かめた。
    it.each([
      ['kochi-14.xlsx', '改正後（全改正）', '別紙三', 2, [3]],
      ['kochi-14.xlsx', '一時保存(2022.4.15)', '別紙三', 1, [2]],
      ['kochi-02.xlsx', '様式', '（用紙A４）', 2, [35]],
      ['inashiki-03.xls', '工事費内訳書作成例', '「工事費内訳書作成に関する注意事項」', 3, [1]],
      ['inashiki-01.xls', '入札（見積）書', '様式第１０号', 1, [1]],
    ] as const)(
      'F-002/AC-8 F-002/AC-31 %s の「%s」の最初の値「%s」は、位置もテキストも実際の行 %i',
      async (name, sheet, value, row, columns) => {
        const read = expectRead(await extractor.extract(corpus(name)));
        const first = read.segments.find((segment) => segment.position?.['sheet'] === sheet);

        expect(first?.position).toEqual({ kind: 'sheet-cell', sheet, row, columns });
        expect(first?.text).toContain(value);
        expect(first?.text).toContain(sheet);
        expect(first?.text).toMatch(new RegExp(`(?<!\\d)${row}(?!\\d)`));
      },
    );

    it.each([
      ['kochi-02.xlsx', '様式', '申請先自治体の長', '殿', 15, [3, 9]],
      ['inashiki-01.xls', '入札（見積）書', '稲敷市長', '様', 12, [2, 14]],
    ] as const)(
      'F-002/AC-8 F-002/AC-31 %s の途中の行も実際の番号で、同じ行のセルを 1 つの部分に並べる',
      async (name, sheet, left, right, row, columns) => {
        const read = expectRead(await extractor.extract(corpus(name)));
        const line = read.segments.find((segment) => segment.text.includes(left));

        expect(line?.position).toEqual({ kind: 'sheet-cell', sheet, row, columns });
        expect(line?.text).toContain(right);
        expect(line?.text).toMatch(new RegExp(`(?<!\\d)${row}(?!\\d)`));
      },
    );
  });

  describe('対象外・失敗・読み取れなかったもの', () => {
    it.each(['archive.zip', 'README', 'setup.exe'])(
      'F-002/AC-39 %s は unsupported で、子プロセスを起こさない',
      async (name) => {
        const pids: number[] = [];
        const idle = openExtractor({ concurrency: 1, timeoutMs: TIMEOUT_MS, onWorkerStart: (pid) => pids.push(pid) });
        try {
          expect(await idle.extract(text(name, '契約の期間は三年です。'))).toEqual({ status: 'unsupported' });
          expect(pids).toEqual([]);
        } finally {
          await idle.close();
        }
      },
    );

    it.each(['broken.pdf', 'broken.docx', 'broken.xlsx'])(
      'F-002/AC-25 %s(中身がただのバイト列)は理由つきの failed になり、次の文書は抽出できる',
      async (name) => {
        const failed = expectFailed(await extractor.extract(text(name, 'this is not a document '.repeat(20))));

        expect(['error', 'empty']).toContain(failed.reason);
        expect(failed.message).not.toBe('');
        expect(joined(expectRead(await extractor.extract(TXT)))).toContain('契約の期間');
      },
    );

    it('F-002/AC-25 0 バイトの .txt は failed・empty になり、次の文書は抽出できる', async () => {
      const failed = expectFailed(await extractor.extract({ name: 'empty.txt', content: new Uint8Array() }));

      expect(failed.reason).toBe('empty');
      expect(joined(expectRead(await extractor.extract(TXT)))).toContain('契約の期間');
    });

    it.each([
      [24, 'unreadable'],
      [99, 'unreadable'],
      [100, 'ok'],
    ] as const)('F-002/AC-26 テキスト層が %i 字の PDF は %s', async (length, status) => {
      const line = 'FilettoTest'.repeat(10).slice(0, length);

      const read = expectRead(await extractor.extract({ name: 'short.pdf', content: pdf(line) }), status);

      expect(joined(read)).toContain('FilettoTest');
    });

    it.each(['short.md', 'short.txt'])('F-002/AC-26 100 字未満の %s は ok', async (name) => {
      const read = expectRead(await extractor.extract(text(name, '契約の期間は三年です。\n')));

      expect(joined(read)).toContain('契約の期間は三年です。');
    });
  });
});

describe('位置の表現の定義の差し替え(positionsPath)', { timeout: TEST_TIMEOUT }, () => {
  it('F-002/AC-33 同梱の config/positions.json は、拡張子から位置の表現の名前への対応を持つ', () => {
    expect(JSON.parse(fs.readFileSync(BUNDLED_POSITIONS, 'utf8'))).toEqual({
      '.pdf': 'page-box',
      '.png': 'image-quad',
      '.jpg': 'image-quad',
      '.jpeg': 'image-quad',
      '.xlsx': 'sheet-cell',
      '.xls': 'sheet-cell',
      '.pptx': 'slide',
      '.docx': 'ordinal',
      '.doc': 'ordinal',
      '.md': 'ordinal',
      '.txt': 'ordinal',
      '.csv': 'ordinal',
    });
  });

  it('F-002/AC-33 .md を line に替えた定義を渡すと、.md の位置の kind が line になる', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-positions-'));
    const positionsPath = path.join(directory, 'positions.json');
    const bundled = JSON.parse(fs.readFileSync(BUNDLED_POSITIONS, 'utf8')) as Record<string, string>;
    fs.writeFileSync(positionsPath, JSON.stringify({ ...bundled, '.md': 'line' }));
    const replaced = openExtractor({ concurrency: 1, timeoutMs: TIMEOUT_MS, positionsPath });
    try {
      const read = expectRead(await replaced.extract(corpus('memo-ja-02.md')));

      expect([...new Set(positionsOf(read).map((position) => position.kind))]).toEqual(['line']);
    } finally {
      await replaced.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('子プロセスの異常と並列', { timeout: TEST_TIMEOUT }, () => {
  // 抽出に数百ミリ秒かかる文書。途中で止めるために使う。
  const slow = corpus('digital-01.pdf');
  const SLOW_WORD = '重点計画';

  it('F-002/AC-38 抽出の途中で子プロセスが落ちると、その 1 件が crashed になり、次は新しい子プロセスで成功する', async () => {
    const pids: number[] = [];
    const extractor = openExtractor({ concurrency: 1, timeoutMs: TIMEOUT_MS, onWorkerStart: (pid) => pids.push(pid) });
    try {
      expectRead(await extractor.extract(TXT));
      expect(pids).toHaveLength(1);

      const pending = extractor.extract(slow);
      await delay(100);
      process.kill(pids[0]!, 'SIGKILL');

      expect(expectFailed(await pending).reason).toBe('crashed');
      expect(joined(expectRead(await extractor.extract(TXT)))).toContain('契約の期間');
      expect(pids).toHaveLength(2);
      expect(pids[1]).not.toBe(pids[0]);
    } finally {
      await extractor.close();
    }
  });

  it('F-002/AC-38 並列 2 で片方の子プロセスが落ちても、もう片方の結果は正しい', async () => {
    const pids: number[] = [];
    const extractor = openExtractor({ concurrency: 2, timeoutMs: TIMEOUT_MS, onWorkerStart: (pid) => pids.push(pid) });
    try {
      // 2 つの子プロセスを先に起こしておき、抽出の途中で落とす。
      await Promise.all([extractor.extract(slow), extractor.extract(slow)]);
      expect(pids).toHaveLength(2);

      const pending = [extractor.extract(slow), extractor.extract(slow)];
      await delay(100);
      process.kill(pids[0]!, 'SIGKILL');
      const results = await Promise.all(pending);

      expect(results.map((result) => result.status).sort()).toEqual(['failed', 'ok']);
      for (const result of results) {
        if (result.status === 'failed') expect(result.reason).toBe('crashed');
        else expect(joined(expectRead(result))).toContain(SLOW_WORD);
      }
    } finally {
      await extractor.close();
    }
  });

  it('F-002/AC-38 上限の時間を超えると failed・timeout になり、10 秒以内に返る', async () => {
    const extractor = openExtractor({ concurrency: 1, timeoutMs: 1 });
    try {
      const started = Date.now();
      const failed = expectFailed(await extractor.extract(slow));

      expect(failed.reason).toBe('timeout');
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      await extractor.close();
    }
  });

  it.each([1, 2])('F-002/AC-38 並列 %i で同時に 5 件呼んでも、結果を取り違えない', async (concurrency) => {
    // ほかの 4 件に無い語で見分ける。
    const cases: ReadonlyArray<readonly [Input, string]> = [
      [corpus('kaminokawa-03.pdf'), '留意事項'],
      [corpus('mhlw-02.pptx'), '馬車道'],
      [corpus('kochi-01.docx'), '障害者手帳'],
      [CSV, 'りんご'],
      [TXT, '見積の提出'],
    ];
    const extractor = openExtractor({ concurrency, timeoutMs: TIMEOUT_MS });
    try {
      const results = await Promise.all(cases.map(([input]) => extractor.extract(input)));

      const found = results.map((result) => {
        const content = joined(expectRead(result));
        return cases.map(([, word]) => word).filter((word) => content.includes(word));
      });
      expect(found).toEqual(cases.map(([, word]) => [word]));
    } finally {
      await extractor.close();
    }
  });

  it('F-002/AC-38 close の後、子プロセスが残らず、extract は failed・error を返す', async () => {
    const pids: number[] = [];
    const extractor = openExtractor({ concurrency: 2, timeoutMs: TIMEOUT_MS, onWorkerStart: (pid) => pids.push(pid) });
    try {
      await Promise.all([extractor.extract(TXT), extractor.extract(CSV)]);
      expect(pids.length).toBeGreaterThan(0);
    } finally {
      await extractor.close();
    }

    await waitUntil(() => !pids.some(isAlive), 'all worker processes to exit');
    expect(expectFailed(await extractor.extract(TXT)).reason).toBe('error');
  });
});
