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

const VARIABLE = 'FILETTO_NOTE_MESSAGES_PATH';
/** Not in CP932, and no Japanese form (a surrogate pair) */
const REMAINING = '\u{20BB7}';

interface Hit {
  readonly location: { readonly status: string; readonly label?: string };
  readonly notes: readonly { readonly code: string; readonly message: string }[];
}

async function hitOf(running: Running, keyword: string): Promise<Hit> {
  const { hits } = await okJson<{ hits: Hit[] }>(await send(running, `/api/search?q=${encodeURIComponent(keyword)}`));
  expect(hits, keyword).toHaveLength(1);
  return hits[0] as Hit;
}

describe('付記文言表(FILETTO_NOTE_MESSAGES_PATH)', () => {
  let rig: Rig;
  let tablePath: string;

  beforeEach(() => {
    rig = new Rig();
    tablePath = path.join(rig.root, 'messages.json');
  });

  afterEach(async () => {
    await rig.dispose();
  });

  const good = { unreadable: '{where} U', 'glyph-remaining': '{where} G' };

  it.each([
    ['ファイルが無い', undefined, undefined],
    ['JSON として読めない', '{ "notes": ', undefined],
    ['JSON だが、表の形ではない', 'null', undefined],
    ['unreadable の文言が無い', JSON.stringify({ notes: { 'glyph-remaining': '{where} G' }, positions: {} }), 'unreadable'],
    ['glyph-remaining の文言が無い', JSON.stringify({ notes: { unreadable: '{where} U' }, positions: {} }), 'glyph-remaining'],
    ['unreadable の文言が空の', JSON.stringify({ notes: { ...good, unreadable: '' }, positions: {} }), 'unreadable'],
    ['glyph-remaining の文言が空の', JSON.stringify({ notes: { ...good, 'glyph-remaining': '' }, positions: {} }), 'glyph-remaining'],
    ['unreadable の文言に {where} が無い', JSON.stringify({ notes: { ...good, unreadable: '読めませんでした' }, positions: {} }), 'unreadable'],
    ['glyph-remaining の文言に {where} が無い', JSON.stringify({ notes: { ...good, 'glyph-remaining': '{page}に在ります' }, positions: {} }), 'glyph-remaining'],
  ] as const)('F-003/AC-11-3 %sとき、{ ok: false, exitCode: 78 } で、変数と項目の名前を標準エラー出力へ書く', async (_label, content, item) => {
    if (content !== undefined) fs.writeFileSync(tablePath, content);

    expect(await rig.boot({ [VARIABLE]: tablePath })).toEqual({ ok: false, exitCode: 78 });

    expect(rig.stderr.join('')).toContain(VARIABLE);
    if (item !== undefined) expect(rig.stderr.join('')).toContain(item);
  });

  it('F-003/AC-11-2 表を差し替えると、付記の文言と位置の名前が、差し替えた表のものになる', async () => {
    fs.writeFileSync(
      tablePath,
      JSON.stringify({
        notes: { unreadable: 'cannot read <{where}>', 'glyph-remaining': 'left in <{where}>' },
        positions: { 'page-box': 'p.{page}', chapter: '{title}: {number}/{number+1}' },
      }),
    );
    rig.doc('a.pdf', [{ text: `pageword ${REMAINING}`, position: { kind: 'page-box', page: 7, box: [0, 0, 1, 1] } }]);
    rig.doc('b.txt', [{ text: 'chapterword', position: { kind: 'chapter', title: '序', number: 0 } }]);
    rig.doc('c.pptx', [{ text: 'slideword', position: { kind: 'slide', slide: 3 } }]);
    rig.doc('d.png', [{ text: 'blurredword', position: null }], 'unreadable');
    const running = await rig.run({ [VARIABLE]: tablePath });

    const paged = await hitOf(running, 'pageword');
    expect(paged.location.label).toBe('p.7');
    expect(paged.notes.map((note) => note.message)).toEqual(['left in <a.pdf のp.7>']);
    expect((await hitOf(running, 'chapterword')).location.label).toBe('序: 0/1');
    // A kind that is not in the table
    expect((await hitOf(running, 'slideword')).location.label).toBe('slide');
    expect((await hitOf(running, 'blurredword')).notes.map((note) => note.message)).toEqual(['cannot read <d.png>']);
  });

  it('F-003/AC-11-2 省略すると、同梱の config/note-messages.json の文言と位置の名前を使う', async () => {
    const positions = [
      [{ kind: 'page-box', page: 3, box: [0, 0, 1, 1] }, '3ページ'],
      [{ kind: 'image-quad', quad: [0, 0, 1, 0, 1, 1, 0, 1] }, '画像の中'],
      [{ kind: 'sheet-cell', sheet: '売上', row: 12, columns: [1] }, 'シート「売上」の12行目'],
      [{ kind: 'slide', slide: 2 }, 'スライド2'],
      [{ kind: 'ordinal', index: 0 }, '1番目の段落'],
    ] as const;
    for (const [index, [position]] of positions.entries()) rig.doc(`${index}.txt`, [{ text: `word${index} ${REMAINING}`, position }]);
    rig.doc('blurred.png', [{ text: 'blurredword', position: null }], 'unreadable');
    const running = await rig.run();
    const bundled = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../config/note-messages.json'), 'utf8')) as { notes: Record<string, string> };

    for (const [index, [, label]] of positions.entries()) {
      const hit = await hitOf(running, `word${index}`);
      expect(hit.location.label).toBe(label);
      expect(hit.notes).toMatchObject([{ code: 'glyph-remaining', message: bundled.notes['glyph-remaining']?.replace('{where}', `${index}.txt の${label}`) }]);
    }
    expect((await hitOf(running, 'blurredword')).notes).toMatchObject([{ code: 'unreadable', message: bundled.notes['unreadable']?.replace('{where}', 'blurred.png') }]);
  });
});
