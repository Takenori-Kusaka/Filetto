import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { start } from '../../src/server/index.js';
import type { StartResult } from '../../src/server/index.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const UNPROCESSED_LIMIT = 'FILETTO_SEARCH_UNPROCESSED_LIMIT';

describe('検索の設定(start を通して)', () => {
  let tempRoot: string;
  let lorePath: string;
  let stderr: string[];
  let results: StartResult[];

  async function boot(value: string | undefined): Promise<StartResult> {
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: path.join(tempRoot, 'source'),
        FILETTO_LORE_PATH: lorePath,
        FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
        FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
        [UNPROCESSED_LIMIT]: value,
      },
      stderr: { write: (text: string) => stderr.push(text) },
      listen: false,
      ingestion: false,
    });
    results.push(result);
    return result;
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-search-config-')));
    lorePath = path.join(tempRoot, 'lore');
    fs.mkdirSync(path.join(tempRoot, 'source'));
    stderr = [];
    results = [];
  });

  afterEach(async () => {
    for (const result of results) if (result.ok) await result.running.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each([['-1'], ['1.5'], ['abc'], ['20件']])(
    `F-003/AC-10 ${UNPROCESSED_LIMIT} が %j のとき、{ ok: false, exitCode: 78 } で、名前を標準エラー出力へ書き、何も開かない`,
    async (value) => {
      expect(await boot(value)).toEqual({ ok: false, exitCode: 78 });

      expect(stderr.join('')).toContain(UNPROCESSED_LIMIT);
      expect(fs.existsSync(lorePath)).toBe(false);
    },
  );

  it.each([[undefined], ['0'], ['5']])(`F-003/AC-10 ${UNPROCESSED_LIMIT} が %j のとき、起動する`, async (value) => {
    expect((await boot(value)).ok).toBe(true);
  });
});
