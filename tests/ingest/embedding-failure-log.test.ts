import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Embedder } from '../../src/embed/index.js';
import type { Extractor } from '../../src/extract/index.js';
import { startIngestion } from '../../src/ingest/index.js';
import type { Ingestion } from '../../src/ingest/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

const extractor: Extractor = {
  versions: { extractor: 'fake 1' },
  extract: () => Promise.resolve({ status: 'ok', usedOcr: false, durationMs: 1, segments: [{ text: '契約書', position: null }] }),
  close: () => Promise.resolve(),
};
const brokenEmbedder: Embedder = {
  dimensions: 2,
  versions: { embedding: 'fake' },
  embedPassages: () => Promise.reject(new Error('計算のプロセスが終了しました')),
  embedQuery: () => Promise.reject(new Error('計算のプロセスが終了しました')),
  close: () => Promise.resolve(),
};

describe('埋め込みの失敗の記録', () => {
  let root: string;
  let ingestion: Ingestion;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-embed-log-')));
  });

  afterEach(async () => {
    await ingestion.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('F-002/AC-37 文書の埋め込みに失敗したら、パスと理由を 1 行で記録し、全文検索では見つかる', async () => {
    const source = path.join(root, 'source');
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, 'a.txt'), 'x');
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
      parts: {
        openExtractor: () => extractor,
        ensureModelFiles: () => Promise.resolve({ status: 'ready', directory: root, downloaded: [] }),
        openEmbedder: () => brokenEmbedder,
      },
    });
    await ingestion.settled();

    const failures = lines.filter((line) => line.includes('a.txt') && line.includes('計算のプロセスが終了しました'));
    expect(failures).toHaveLength(1);
    expect((await ingestion.search.search('契約')).hits.map((hit) => hit.paths)).toEqual([['a.txt']]);
  });
});
