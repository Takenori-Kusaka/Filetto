import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentHashOf } from '../../src/derived/index.js';
import type { Segment } from '../../src/derived/index.js';
import type { ExtractionResult } from '../../src/extract/index.js';
import { start } from '../../src/server/index.js';
import type { Running, StartOptions, StartResult } from '../../src/server/index.js';

// Every start opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Modification times of files that were finished long before the scan */
const OLD = new Date('2026-01-02T03:04:05.000Z');
const HOUR = 3_600_000;

/** A temporary source directory, a fake extractor and the app without a port. */
class Rig {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-f003-')));
  readonly sourceDir = path.join(this.root, 'source');
  readonly lorePath = path.join(this.root, 'lore');
  readonly derivedPath = path.join(this.root, 'derived');
  readonly stderr: string[] = [];
  private readonly runnings: Running[] = [];
  private readonly results = new Map<string, () => Promise<ExtractionResult>>();

  constructor() {
    fs.mkdirSync(this.sourceDir);
  }

  put(relativePath: string, content: string | Uint8Array, modifiedAt = OLD): void {
    const target = path.join(this.sourceDir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.utimesSync(target, modifiedAt, modifiedAt);
  }

  /** What the extractor returns for this content. Without it, the content as one part. */
  extracts(content: string | Uint8Array, result: ExtractionResult | (() => Promise<ExtractionResult>)): void {
    this.results.set(contentHashOf(Buffer.from(content)), typeof result === 'function' ? result : async () => result);
  }

  /** Puts a file whose extracted parts are `segments`. The bytes are unrelated to the text. */
  doc(relativePath: string, segments: readonly Segment[], status: 'ok' | 'unreadable' = 'ok'): void {
    const content = `bytes of ${relativePath}`;
    this.extracts(content, { status, segments, usedOcr: false, durationMs: 1 });
    this.put(relativePath, content);
  }

  async boot(env: Readonly<Record<string, string>> = {}, scanIntervalMs = HOUR, overrides: Partial<StartOptions> = {}): Promise<StartResult> {
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: this.sourceDir,
        FILETTO_LORE_PATH: this.lorePath,
        FILETTO_TRASH_PATH: path.join(this.root, 'trash'),
        FILETTO_DERIVED_PATH: this.derivedPath,
        ...env,
      },
      stderr: { write: (text: string) => this.stderr.push(text) },
      listen: false,
      ingestion: {
        scanIntervalMs,
        parts: {
          openExtractor: () => ({
            versions: { extractor: 'fake 1' },
            extract: async ({ content }) => {
              const known = this.results.get(contentHashOf(content));
              if (known !== undefined) return await known();
              return { status: 'ok', segments: [{ text: Buffer.from(content).toString('utf8'), position: null }], usedOcr: false, durationMs: 1 };
            },
            close: async () => undefined,
          }),
          ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
          openTokenizer: async () => ({
            versions: { tokenizer: 'words 1' },
            tokens: (text) =>
              text
                .toLowerCase()
                .split(/[^\p{L}\p{N}]+/u)
                .filter((word) => word !== ''),
          }),
        },
      },
      ...overrides,
    });
    if (result.ok) this.runnings.push(result.running);
    return result;
  }

  /** Starts, and waits until the files that are present have been processed. */
  async run(env: Readonly<Record<string, string>> = {}, scanIntervalMs = HOUR, overrides: Partial<StartOptions> = {}): Promise<Running> {
    const result = await this.boot(env, scanIntervalMs, overrides);
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${this.stderr.join('')}`);
    await result.running.ingestion?.settled();
    return result.running;
  }

  async dispose(): Promise<void> {
    for (const running of this.runnings) {
      try {
        await running.close();
      } catch {
        // cleanup only
      }
    }
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function send(running: Running, target: string, method = 'GET', body?: unknown): Promise<Response> {
  const init = body === undefined ? { method } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  return await running.handle(new Request(`http://localhost${target}`, init));
}

async function okJson<T>(response: Response): Promise<T> {
  const body = await response.text();
  expect(response.status, body).toBe(200);
  return JSON.parse(body) as T;
}

const VARIABLE = 'FILETTO_TEXT_LIMIT_CHARACTERS';

describe('1 回に返す抽出テキストの上限(FILETTO_TEXT_LIMIT_CHARACTERS)', () => {
  let rig: Rig;

  beforeEach(() => {
    rig = new Rig();
  });

  afterEach(async () => {
    await rig.dispose();
  });

  it.each(['0', '-1', '1.5', 'abc'])('F-003/AC-15 %j のとき、{ ok: false, exitCode: 78 } で、名前を標準エラー出力へ書く', async (value) => {
    expect(await rig.boot({ [VARIABLE]: value })).toEqual({ ok: false, exitCode: 78 });

    expect(rig.stderr.join('')).toContain(VARIABLE);
  });

  it.each([
    ['省略すると 20,000 字', {}, 20_000],
    ['1 を設定すると 1 字', { [VARIABLE]: '1' }, 1],
  ] as ReadonlyArray<readonly [string, Record<string, string>, number]>)('F-003/AC-15 %sまで返し、1 字でも超えれば 413', async (_label, env, limit) => {
    const text = `limitword ${'あ'.repeat(20_001)}`;
    const total = [...text].length;
    rig.doc('long.txt', [{ text, position: null }]);
    const running = await rig.run(env);
    const { hits } = await okJson<{ hits: { files: { id: string }[] }[] }>(await send(running, '/api/search?q=limitword'));
    const target = `/api/documents/${encodeURIComponent(hits[0]?.files[0]?.id ?? '')}/text`;

    expect((await okJson<{ text: string }>(await send(running, `${target}?length=${limit}`))).text).toBe(text.slice(0, limit));
    for (const query of ['', `?length=${limit + 1}`]) {
      const response = await send(running, `${target}${query}`);
      expect(response.status, query).toBe(413);
      expect(await response.json()).toMatchObject({ error: { code: 'text-too-large', totalCharacters: total } });
    }
  });
});
