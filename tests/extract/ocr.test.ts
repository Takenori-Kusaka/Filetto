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
});
