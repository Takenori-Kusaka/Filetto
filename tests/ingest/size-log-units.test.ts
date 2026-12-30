import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

describe('派生物の大きさの記録の単位', () => {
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
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-size-units-')));
  });

  afterEach(async () => {
    await ingestion?.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  /** 派生物のデータベースの、実際の大きさ(バイト) */
  const derivedBytes = (): number => {
    const file = path.join(root, 'derived', 'derived.db');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()').get();
      return Number(row?.['bytes']);
    } finally {
      db.close();
    }
  };

  it.each([
    ['1024 バイト未満の原本はバイト', 1000, '1000 バイト'],
    ['1024 バイトを超える原本は KB', 10_240, '10.0 KB'],
  ])('DF-002 派生物と原本の実際の大きさを、割合の代わりに記録する(%s)', async (_, bytes, original) => {
    const lines = await run(bytes);

    expect(lines).toHaveLength(1);
    const found = /^派生物の大きさが、原本の 50% を超えました: 派生物 (\d+\.\d) (KB|MB)、原本 (.+)$/.exec(lines[0] as string);
    expect(found, lines[0]).not.toBeNull();
    const [, value, unit, source] = found as RegExpExecArray;
    expect(source).toBe(original);
    expect(value).toBe((derivedBytes() / (unit === 'MB' ? 1024 ** 2 : 1024)).toFixed(1));
  });
});
