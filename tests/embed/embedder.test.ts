import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EmbedderError, loadModelManifest, openEmbedder } from '../../src/embed/index.js';
import type { Embedder } from '../../src/embed/index.js';

/** The directory that holds the files of the real model. Without it, the tests with the real model are skipped. */
const MODEL_DIRECTORY = process.env['FILETTO_TEST_MODEL_DIRECTORY'] ?? '';
const TIMEOUT = 120_000;

function dot(a: Float32Array, b: Float32Array): number {
  expect(a.length).toBe(b.length);
  return a.reduce((sum, value, index) => sum + value * (b[index] as number), 0);
}

function expectUnitVector(vector: Float32Array | undefined): asserts vector is Float32Array {
  expect(vector).toBeInstanceOf(Float32Array);
  const checked = vector as Float32Array;
  expect(checked).toHaveLength(384);
  expect(Math.abs(Math.sqrt(dot(checked, checked)) - 1)).toBeLessThanOrEqual(1e-5);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function expectStopped(pid: number): Promise<void> {
  await expect.poll(() => isRunning(pid), { timeout: 10_000, interval: 50 }).toBe(false);
}

describe('モデルが無いときの埋め込み', () => {
  it('F-002/AC-38 無いディレクトリを渡すと、embedPassages も embedQuery も EmbedderError', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-embedder-'));
    const embedder = openEmbedder({ directory: path.join(root, 'missing'), manifest: loadModelManifest() });
    try {
      await expect(embedder.embedPassages(['契約書'])).rejects.toBeInstanceOf(EmbedderError);
      await expect(embedder.embedQuery('契約書')).rejects.toBeInstanceOf(EmbedderError);
    } finally {
      await embedder.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, TIMEOUT);
});

describe.skipIf(MODEL_DIRECTORY === '')('本物のモデルでの埋め込み', () => {
  describe('ベクトル', () => {
    let embedder: Embedder;

    beforeAll(() => {
      embedder = openEmbedder({ directory: MODEL_DIRECTORY, manifest: loadModelManifest() });
    });

    afterAll(async () => {
      await embedder?.close();
    });

    it('F-002/AC-19 384 次元で、長さが 1', async () => {
      expect(embedder.dimensions).toBe(384);
      const vectors = await embedder.embedPassages(['契約書の提出期限', 'The quick brown fox']);

      expect(vectors).toHaveLength(2);
      for (const vector of vectors) expectUnitVector(vector);
      expectUnitVector(await embedder.embedQuery('契約書'));
    }, TIMEOUT);

    it('F-002/AC-19 同じ文は同じベクトルになる', async () => {
      const [first] = await embedder.embedPassages(['契約書の提出期限']);
      const [second] = await embedder.embedPassages(['契約書の提出期限']);

      expectUnitVector(first);
      expect(second).toEqual(first);
    }, TIMEOUT);

    it('F-002/AC-19 長さの違う文をまとめて渡しても、1 件ずつと同じベクトルが渡した順に返る', async () => {
      const texts = ['今日の天気は晴れ', '契約書の提出期限は、来月の末日までとする。'.repeat(20), '請求', 'The quick brown fox'];

      const together = await embedder.embedPassages(texts);

      expect(together).toHaveLength(texts.length);
      for (const [index, text] of texts.entries()) {
        const [alone] = await embedder.embedPassages([text]);
        expectUnitVector(alone);
        expect(dot(together[index] as Float32Array, alone), text.slice(0, 20)).toBeGreaterThanOrEqual(0.9999);
      }
    }, TIMEOUT);

    it('F-002/AC-19 空の配列には空の配列を返す', async () => {
      expect(await embedder.embedPassages([])).toEqual([]);
    }, TIMEOUT);

    it('F-002/AC-19 意味の近い文は、遠い文より近い', async () => {
      const query = await embedder.embedQuery('契約書の提出期限');
      const [near, far] = await embedder.embedPassages(['契約の書類はいつまでに出すか', '今日の天気は晴れ']);

      expect(dot(query, near as Float32Array)).toBeGreaterThan(dot(query, far as Float32Array));
    }, TIMEOUT);

    it('F-002/AC-19 2 万字の文でも失敗しない', async () => {
      const text = '契約書の提出期限は来月の末日とする。'.repeat(1_200).slice(0, 20_000);
      expect(text).toHaveLength(20_000);

      const [vector] = await embedder.embedPassages([text]);

      expectUnitVector(vector);
    }, TIMEOUT);
  });

  describe('子プロセス', () => {
    let embedder: Embedder | undefined;
    let pids: number[];

    function open(): Embedder {
      pids = [];
      embedder = openEmbedder({
        directory: MODEL_DIRECTORY,
        manifest: loadModelManifest(),
        onWorkerStart: (pid) => pids.push(pid),
      });
      return embedder;
    }

    afterEach(async () => {
      await embedder?.close();
      embedder = undefined;
    });

    it('F-002/AC-38 計算の途中で子プロセスが落ちると EmbedderError になり、次の呼び出しは新しい子プロセスで成功する', async () => {
      const target = open();
      await target.embedQuery('準備');
      expect(pids).toHaveLength(1);
      const first = pids[0] as number;
      expect(first).not.toBe(process.pid);

      // Enough work that the process is still computing when it is killed.
      const pending = target.embedPassages(Array.from({ length: 500 }, (_, index) => `${index} 契約書の提出期限。`.repeat(40)));
      const rejected = expect(pending).rejects.toBeInstanceOf(EmbedderError);
      await new Promise((resolve) => setTimeout(resolve, 50));
      process.kill(first, 'SIGKILL');
      await rejected;

      const [vector] = await target.embedPassages(['契約書']);
      expectUnitVector(vector);
      expect(pids).toHaveLength(2);
      expect(pids[1]).not.toBe(first);
    }, TIMEOUT);

    it('F-002/AC-38 close() の後の呼び出しは EmbedderError で、子プロセスが残らない', async () => {
      const target = open();
      await target.embedQuery('準備');
      expect(isRunning(pids[0] as number)).toBe(true);

      await target.close();

      await expect(target.embedPassages(['契約書'])).rejects.toBeInstanceOf(EmbedderError);
      await expect(target.embedQuery('契約書')).rejects.toBeInstanceOf(EmbedderError);
      expect(pids).toHaveLength(1);
      await expectStopped(pids[0] as number);
    }, TIMEOUT);
  });
});
