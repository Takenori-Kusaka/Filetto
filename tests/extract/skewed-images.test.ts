import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openExtractor, type ExtractionResult, type Extractor, type Segment } from '../../src/extract/index.js';

type Read = Extract<ExtractionResult, { readonly segments: readonly Segment[] }>;
type Point = readonly [number, number];

const CORPUS = path.resolve(import.meta.dirname, '..', '..', 'docs', 'spikes', 'assets', 'corpus');
// OCR のモデルを初回に取得するため、上限を長く取る。
const OCR_TIMEOUT = 180_000;
// 傾いた行の四角形は、文字の周りに少し余白が付く(向きを回さずに読むと、角のずれは最大 12 画素ほど)。
const TOLERANCE = 15;

/** 見本の画像の 1 行。box は、傾ける前の画像の画素(左・上・右・下) */
interface Sample {
  readonly name: string;
  readonly text: string;
  readonly box: readonly [number, number, number, number];
}
const TITLE: Sample = { name: 'fig-kakei-02.png', text: '家計調査結果の最近の動向', box: [449, 39, 1233, 115] };
const GUIDANCE: Sample = { name: 'fig-digital-02.png', text: 'データ取扱いルールに焦点を当てたものである', box: [261, 1076, 1031, 1103] };
const NOTE: Sample = { name: 'fig-kakei-01.png', text: '年をまたぐ期間で時系列比較をする際は', box: [213, 822, 983, 853] };

interface Canvas {
  getContext(kind: '2d'): {
    fillStyle: string;
    fillRect(x: number, y: number, width: number, height: number): void;
    translate(x: number, y: number): void;
    rotate(radians: number): void;
    scale(x: number, y: number): void;
    drawImage(image: unknown, x: number, y: number): void;
  };
  toBuffer(type: 'image/png'): Buffer;
}
// pdfjs-dist が依存として入れている部品を、pdfjs-dist から辿る。
const canvas = createRequire(createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.mjs'))('@napi-rs/canvas') as {
  createCanvas(width: number, height: number): Canvas;
  loadImage(source: Buffer): Promise<{ readonly width: number; readonly height: number }>;
};

/** 見本を、時計回りに degrees 度傾けた(mirrored なら左右を反転した)白地の画像と、その画像での行の 4 つの角 */
async function drawn({ name, box }: Sample, { degrees = 0, mirrored = false }): Promise<{ content: Buffer; width: number; height: number; corners: Point[] }> {
  const image = await canvas.loadImage(fs.readFileSync(path.join(CORPUS, name)));
  const [cos, sin, flip] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180), mirrored ? -1 : 1];
  const width = Math.ceil(image.width * Math.abs(cos) + image.height * Math.abs(sin));
  const height = Math.ceil(image.width * Math.abs(sin) + image.height * Math.abs(cos));
  const target = canvas.createCanvas(width, height);
  const context = target.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, height);
  context.translate(width / 2, height / 2);
  context.rotate((degrees * Math.PI) / 180);
  context.scale(flip, 1);
  context.drawImage(image, -image.width / 2, -image.height / 2);

  const [left, top, right, bottom] = box;
  const corners = ([[left, top], [right, top], [right, bottom], [left, bottom]] as const).map(([x, y]): Point => {
    const [dx, dy] = [flip * (x - image.width / 2), y - image.height / 2];
    return [width / 2 + dx * cos - dy * sin, height / 2 + dx * sin + dy * cos];
  });
  return { content: target.toBuffer('image/png'), width, height, corners };
}

const compact = (text: string): string => text.normalize('NFKC').replace(/\s/g, '');

describe('傾いた画像と、左右の反転した画像の文字認識(OCR)', { timeout: OCR_TIMEOUT }, () => {
  let extractor: Extractor;

  /** 行が読め、位置が、渡した画像の画素でその行の場所を囲む。角の並びの順は問わない */
  async function expectLineAt(sample: Sample, change: { degrees?: number; mirrored?: boolean }): Promise<void> {
    const image = await drawn(sample, change);
    const result = await extractor.extract({ name: 'photo.png', content: image.content });
    expect(result, JSON.stringify(result).slice(0, 300)).toMatchObject({ status: 'ok', usedOcr: true });
    const { segments } = result as Read;

    const line = segments.find(({ text }) => compact(text).includes(sample.text));
    expect(line, segments.map(({ text }) => text).join('\n').slice(0, 500)).toBeDefined();
    expect(line?.position).toMatchObject({ kind: 'image-quad' });
    const points = line?.position?.['points'] as readonly number[];
    expect(points).toHaveLength(8);
    const found = [0, 2, 4, 6].map((index): Point => [points[index] as number, points[index + 1] as number]);
    for (const [x, y] of image.corners) {
      const apart = Math.min(...found.map(([px, py]) => Math.hypot(px - x, py - y)));
      expect(apart, `行の位置 ${points.join(', ')}。期待 ${image.corners.flat().map(Math.round).join(', ')}`).toBeLessThanOrEqual(TOLERANCE);
    }
  }

  beforeAll(() => {
    extractor = openExtractor({ concurrency: 1, timeoutMs: OCR_TIMEOUT });
  });
  afterAll(async () => {
    await extractor?.close();
  });

  it.each<[number, Sample]>([
    [15, GUIDANCE],
    [-15, GUIDANCE],
    [30, NOTE],
    [45, TITLE],
    [-45, TITLE],
  ])('DF-004 時計回りに %i 度傾いた画像でも文字を読み、位置は元の画像の画素で行を囲む', async (degrees, sample) => {
    await expectLineAt(sample, { degrees });
  });

  it('DF-004 左右の反転した画像でも文字を読み、位置は元の画像の画素で鏡文字の行を囲む', async () => {
    await expectLineAt(TITLE, { mirrored: true });
  });
});
