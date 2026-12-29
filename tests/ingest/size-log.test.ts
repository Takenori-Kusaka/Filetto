import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Extractor } from '../../src/extract/index.js';
import { startIngestion } from '../../src/ingest/index.js';
import type { Ingestion } from '../../src/ingest/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

/** 渡された内容を、そのまま本文として返す抽出器 */
const plainExtractor: Extractor = {
  versions: { extractor: 'fake 1' },
  extract: ({ content }) =>
    Promise.resolve({ status: 'ok', usedOcr: false, durationMs: 1, segments: [{ text: Buffer.from(content).toString('latin1').slice(0, 200), position: null }] }),
  close: () => Promise.resolve(),
};

describe('派生物の大きさの記録', () => {
  let root: string;
  let ingestion: Ingestion | undefined;

  const run = async (bytes: number): Promise<string[]> => {
    const source = path.join(root, 'source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'a.txt'), 'word '.repeat(bytes / 5));
    fs.utimesSync(path.join(source, 'a.txt'), new Date(0), new Date(0));
    const lines: string[] = [];
    ingestion = await startIngestion({
      source: await openSourceRoot(source),
      derivedPath: path.join(root, 'derived'),
      modelPath: path.join(root, 'models'),
      extract: { concurrency: 1, timeoutMs: 1000 },
      chunk: { characters: 400, overlap: 100 },
      weights: { text: 3, vector: 7 },
      scanIntervalMs: 60_000,
      log: (line) => lines.push(line),
      parts: { openExtractor: () => plainExtractor, ensureModelFiles: () => Promise.resolve({ status: 'unavailable', message: 'none' }) },
    });
    await ingestion.settled();
    return lines.filter((line) => line.includes('50%'));
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-size-')));
  });

  afterEach(async () => {
    await ingestion?.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('F-002 非機能(資源) 派生物の大きさが原本の 50% を超えたら、1 行で記録する', async () => {
    expect(await run(1000)).toHaveLength(1);
  });

  it('F-002 非機能(資源) 50% 以下なら記録しない', async () => {
    expect(await run(5_000_000)).toEqual([]);
  });
});
