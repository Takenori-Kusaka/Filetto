import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openExtractor, type ExtractionResult, type Extractor, type Segment } from '../../src/extract/index.js';

type Read = Extract<ExtractionResult, { readonly segments: readonly Segment[] }>;

const CORPUS = path.resolve(import.meta.dirname, '..', '..', 'docs', 'spikes', 'assets', 'corpus');
// OCR のモデルを初回に取得するため、上限を長く取る。
const OCR_TIMEOUT = 180_000;

// 表題「家計調査結果の最近の動向」の在る場所(回す前の画像の画素。左上・右上・右下・左下)。
const UPRIGHT = { name: 'fig-kakei-02.png', width: 1684, height: 1191 };
const TITLE = '家計調査結果の最近の動向';
const TITLE_CORNERS = [
  [449, 39],
  [1233, 39],
  [1233, 115],
  [449, 115],
] as const;
const TOLERANCE = 5;

type Degrees = 90 | 180 | 270;
interface Canvas {
  getContext(kind: '2d'): { translate(x: number, y: number): void; rotate(radians: number): void; drawImage(image: unknown, x: number, y: number): void };
  toBuffer(type: 'image/png' | 'image/jpeg'): Buffer;
}
// pdfjs-dist が依存として入れている部品を、pdfjs-dist から辿る。
const canvas = createRequire(createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.mjs'))('@napi-rs/canvas') as {
  createCanvas(width: number, height: number): Canvas;
  loadImage(source: Buffer): Promise<unknown>;
};

/** 正しい向きの画像を、時計回りに回した画像 */
async function turned(degrees: Degrees, type: 'image/png' | 'image/jpeg'): Promise<{ content: Buffer; width: number; height: number }> {
  const [width, height] = degrees === 180 ? [UPRIGHT.width, UPRIGHT.height] : [UPRIGHT.height, UPRIGHT.width];
  const target = canvas.createCanvas(width, height);
  const context = target.getContext('2d');
  context.translate(width / 2, height / 2);
  context.rotate((degrees * Math.PI) / 180);
  context.drawImage(await canvas.loadImage(fs.readFileSync(path.join(CORPUS, UPRIGHT.name))), -UPRIGHT.width / 2, -UPRIGHT.height / 2);
  return { content: target.toBuffer(type), width, height };
}

/** 回した画像での、表題の 4 つの角 */
const titleCorners = (degrees: Degrees): number[] =>
  TITLE_CORNERS.flatMap(([x, y]) => {
    if (degrees === 90) return [UPRIGHT.height - y, x];
    if (degrees === 180) return [UPRIGHT.width - x, UPRIGHT.height - y];
    return [y, UPRIGHT.width - x];
  });

/** JPEG の先頭(SOI の直後)へ、向きだけを持つ EXIF の区画を入れる */
function withOrientation(jpeg: Buffer, orientation: number): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10); // Orientation
  tiff.writeUInt16BE(3, 12); // SHORT
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientation, 18);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)]);
}

/** JPEG 1 枚をページの全面に置いた、テキスト層の無い PDF。1 画素を 0.5 pt にする */
function scannedPdf(jpeg: Buffer, width: number, height: number, rotate: number): Buffer {
  const [pageWidth, pageHeight] = [width / 2, height / 2];
  const drawing = `q ${pageWidth} 0 0 ${pageHeight} 0 0 cm /Im0 Do Q`;
  const objects = [
    ['<< /Type /Catalog /Pages 2 0 R >>'],
    ['<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Rotate ${rotate} /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>`],
    [`<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`],
    [
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
      jpeg,
      '\nendstream',
    ],
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const size = (): number => parts.reduce((sum, part) => sum + part.length, 0);
  const offsets = objects.map((object, index) => {
    const offset = size();
    parts.push(Buffer.from(`${index + 1} 0 obj\n`), ...object.map((part) => Buffer.from(part as string)), Buffer.from('\nendobj\n'));
    return offset;
  });
  const table = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(Buffer.from(`xref\n0 6\n0000000000 65535 f \n${table}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${size()}\n%%EOF\n`));
  return Buffer.concat(parts);
}

const compact = (text: string): string => text.normalize('NFKC').replace(/\s/g, '');

describe('文字認識(OCR)を使う抽出', { timeout: OCR_TIMEOUT }, () => {
  let extractor: Extractor;

  async function read(name: string, content: Buffer = fs.readFileSync(path.join(CORPUS, name))): Promise<Read> {
    const result = await extractor.extract({ name, content });
    expect(result, JSON.stringify(result).slice(0, 300)).toMatchObject({ status: 'ok' });
    return result as Read;
  }

  /** 表題が 1 行で読め、位置が、渡した画像の画素で表題の場所を指し、どの行も画像の中に収まる */
  function expectTitleAt(result: Read, degrees: Degrees, image: { readonly width: number; readonly height: number }): void {
    const title = result.segments.find(({ text }) => compact(text).includes(TITLE));
    expect(title, result.segments.map(({ text }) => text).join('\n').slice(0, 500)).toBeDefined();
    expect(title?.position).toMatchObject({ kind: 'image-quad' });
    const points = title?.position?.['points'] as readonly number[];
    const corners = titleCorners(degrees);
    expect(points).toHaveLength(8);
    const apart = Math.max(...points.map((value, index) => Math.abs(value - (corners[index] as number))));
    expect(apart, `表題の位置 ${points.join(', ')}。期待 ${corners.join(', ')}`).toBeLessThanOrEqual(TOLERANCE);

    for (const { text, position } of result.segments) {
      if (position === null) continue;
      (position['points'] as readonly number[]).forEach((value, index) => {
        expect(value, text).toBeGreaterThanOrEqual(0);
        expect(value, text).toBeLessThanOrEqual(index % 2 === 0 ? image.width : image.height);
      });
    }
  }

  beforeAll(() => {
    extractor = openExtractor({ concurrency: 1, timeoutMs: OCR_TIMEOUT });
  });
  afterAll(async () => {
    await extractor?.close();
  });

  it('F-002/AC-7 F-002/AC-30 画像は OCR で読み、位置は行ごとの四角形(image-quad)になる', async () => {
    const result = await read('fig-kakei-02.png');
    const positions = result.segments.flatMap((segment) => (segment.position === null ? [] : [segment.position]));

    expect(result.usedOcr).toBe(true);
    expect(result.segments.map((segment) => segment.text).join('')).toContain('家計調査');
    expect(positions.length).toBeGreaterThan(0);
    for (const position of positions) {
      expect(position.kind).toBe('image-quad');
      const points = position['points'];
      expect(points).toHaveLength(8);
      expect((points as readonly number[]).every((value) => Number.isFinite(value))).toBe(true);
    }
  });

  it.each<[Degrees]>([[90], [180]])('F-002/AC-7 F-002/AC-30 時計回りに %i 度回った画像でも文字を読み、位置は元の画像の画素で指す', async (degrees) => {
    const image = await turned(degrees, 'image/png');

    expectTitleAt(await read('turned.png', image.content), degrees, image);
  });

  it('F-002/AC-7 F-002/AC-30 EXIF の向きが付いた横倒しの JPEG でも文字を読み、位置は向きを当てる前の画素で指す', async () => {
    // 向き 6 は「時計回りに 90 度回して表示する」。中身の画素は、正しい向きから時計回りに 270 度回っている。
    const image = await turned(270, 'image/jpeg');

    expectTitleAt(await read('photo.jpg', withOrientation(image.content, 6)), 270, image);
  });

  it('F-002/AC-7 F-002/AC-30 /Rotate 90 の付いたスキャン PDF でも文字を読み、box は向きを当てる前の PDF の座標で指す', async () => {
    // 表示のときに時計回りに 90 度回るので、中身の画像は 270 度回しておく。
    const image = await turned(270, 'image/jpeg');
    const result = await read('scan.pdf', scannedPdf(image.content, image.width, image.height, 90));
    const title = result.segments.find(({ text }) => compact(text).includes(TITLE));

    expect(result.usedOcr).toBe(true);
    expect(title, result.segments.map(({ text }) => text).join('\n').slice(0, 500)).toBeDefined();
    expect(title?.position).toMatchObject({ kind: 'page-box', page: 1 });
    // 画像の中の表題は x 39〜115、y 451〜1235(原点は左上)。ページの高さは 842 pt で、1 画素は 0.5 pt。
    const expected = [19.5, 224.5, 57.5, 616.5];
    const box = title?.position?.['box'] as readonly number[];
    expect(box).toHaveLength(4);
    const apart = Math.max(...box.map((value, index) => Math.abs(value - (expected[index] as number))));
    expect(apart, `表題の box ${box.join(', ')}。期待 ${expected.join(', ')}`).toBeLessThanOrEqual(TOLERANCE);
  });

  it('F-002/AC-7 テキスト層のある PDF には OCR を使わない', async () => {
    expect((await read('kaminokawa-03.pdf')).usedOcr).toBe(false);
  });

  it('F-002/AC-30 スキャンした PDF の box は、PDF の座標で行の実際の場所を指す', async () => {
    const [width, height] = [893, 1263];
    const result = await read('scan-kochi-04.pdf');
    const located = result.segments.flatMap(({ text, position }) => (position === null ? [] : [{ text, position }]));

    expect(result.usedOcr).toBe(true);
    expect(new Set(located.map(({ position }) => position['page']))).toEqual(new Set([1, 2, 3]));
    for (const { text, position } of located) {
      expect(position.kind).toBe('page-box');
      expect(position['box'], text).toHaveLength(4);
      const [x0, y0, x1, y1] = position['box'] as [number, number, number, number];
      expect(x0, text).toBeGreaterThanOrEqual(0);
      expect(y0, text).toBeGreaterThanOrEqual(0);
      expect(x1, text).toBeGreaterThan(x0);
      expect(y1, text).toBeGreaterThan(y0);
      expect(x1, text).toBeLessThanOrEqual(width);
      expect(y1, text).toBeLessThanOrEqual(height);
    }

    const title = located.find(
      ({ text, position }) => position['page'] === 1 && text.replace(/\s/g, '').includes('高知県建設工事競争入札'),
    );
    expect(title).toBeDefined();
    const [, bottom, , top] = title?.position['box'] as [number, number, number, number];
    // 原点は左下なので、ページの上からの割合へ直す。段落は題名で始まり、後ろの「(趣旨)」と第1条の行も含む。
    expect(1 - top / height).toBeGreaterThanOrEqual(0.05);
    expect(1 - top / height).toBeLessThanOrEqual(0.12);
    // 題名の 2 行を覆う(ページの画像で測ると、題名の 2 行目の下端は上から 137)。
    expect(height - bottom).toBeGreaterThanOrEqual(137);
  });
});
