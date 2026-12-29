import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openExtractor, type ExtractionResult, type Extractor, type Segment } from '../../src/extract/index.js';

type Read = Extract<ExtractionResult, { readonly segments: readonly Segment[] }>;

const CORPUS = path.resolve(import.meta.dirname, '..', '..', 'docs', 'spikes', 'assets', 'corpus');
// OCR のモデルを初回に取得するため、上限を長く取る。
const OCR_TIMEOUT = 180_000;

describe('文字認識(OCR)を使う抽出', { timeout: OCR_TIMEOUT }, () => {
  let extractor: Extractor;

  async function read(name: string): Promise<Read> {
    const result = await extractor.extract({ name, content: fs.readFileSync(path.join(CORPUS, name)) });
    expect(result, JSON.stringify(result).slice(0, 300)).toMatchObject({ status: 'ok' });
    return result as Read;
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
