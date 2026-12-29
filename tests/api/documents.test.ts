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
const NEWER = new Date('2026-01-03T03:04:05.000Z');
/** Upper limit of every wait. Reached only when the test fails */
const WAIT = { timeout: 15_000, interval: 10 };
const HOUR = 3_600_000;
const FAST = 20;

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

interface FoundFile {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly revision: string;
}

interface TextBody {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly revision: string;
  readonly status: string;
  readonly totalCharacters: number;
  readonly start: number;
  readonly text: string;
}

interface ErrorBody {
  readonly code: string;
  readonly message: string;
  readonly reason?: string;
  readonly totalCharacters?: number;
}

/** The files that a keyword finds. Every keyword of these tests is in one content only. */
async function filesOf(running: Running, keyword: string): Promise<FoundFile[]> {
  const body = await okJson<{ hits: { revision: string; files: { id: string; name: string; path: string }[] }[] }>(
    await send(running, `/api/search?q=${encodeURIComponent(keyword)}`),
  );
  return body.hits.flatMap((hit) => hit.files.map((file) => ({ ...file, revision: hit.revision })));
}

async function fileOf(running: Running, keyword: string): Promise<FoundFile> {
  const [file] = await filesOf(running, keyword);
  if (file === undefined) throw new Error(`the search must find ${keyword}`);
  return file;
}

function getText(running: Running, id: string, query = ''): Promise<Response> {
  return send(running, `/api/documents/${encodeURIComponent(id)}/text${query}`);
}

function getContent(running: Running, id: string, query = ''): Promise<Response> {
  return send(running, `/api/documents/${encodeURIComponent(id)}/content${query}`);
}

const withRevision = (revision: string): string => `?revision=${encodeURIComponent(revision)}`;

async function errorOf(response: Response, status: number): Promise<ErrorBody> {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  const { error } = JSON.parse(body) as { error: ErrorBody };
  expect(typeof error.message).toBe('string');
  return error;
}

async function bytesOf(response: Response): Promise<Buffer> {
  expect(response.status).toBe(200);
  return Buffer.from(await response.arrayBuffer());
}

describe('抽出テキストと原本(GET /api/documents/{id}/text・/content)', () => {
  let rig: Rig;

  beforeEach(() => {
    rig = new Rig();
  });

  afterEach(async () => {
    await rig.dispose();
  });

  it('F-003/AC-13 抽出テキストの全体を、部分を読む順につないだ、字形の置き換えの後の文字列で返す。読み取れなかった文書は status が unreadable', async () => {
    rig.doc('資料/mix.txt', [
      { text: '一行目 mixword', position: { kind: 'ordinal', index: 0 } },
      { text: '日本語の', position: null },
      { text: '続き', position: null, continues: true },
      { text: 'hello', position: { kind: 'ordinal', index: 2 } },
      { text: 'world', position: { kind: 'ordinal', index: 2 }, continues: true },
      { text: '漢字', position: { kind: 'ordinal', index: 3 } },
      { text: 'abc', position: { kind: 'ordinal', index: 3 }, continues: true },
      { text: '项目😀', position: { kind: 'ordinal', index: 4 } },
    ]);
    rig.doc('blurred.png', [{ text: 'blurredword', position: null }], 'unreadable');
    const running = await rig.run();
    const expected = '一行目 mixword\n日本語の続き\nhello world\n漢字 abc\n項目😀';

    const mix = await fileOf(running, 'mixword');
    expect(await okJson<TextBody>(await getText(running, mix.id))).toEqual({
      id: mix.id,
      name: 'mix.txt',
      path: '資料/mix.txt',
      revision: mix.revision,
      status: 'ok',
      totalCharacters: [...expected].length,
      start: 0,
      text: expected,
    });

    const blurred = await fileOf(running, 'blurredword');
    expect(await okJson<TextBody>(await getText(running, blurred.id))).toMatchObject({ id: blurred.id, status: 'unreadable', text: 'blurredword' });
  });

  it('F-003/AC-45 start と length の範囲だけを、コードポイントで数えて返す。範囲が全体を超えても 200。整数でない値は 400', async () => {
    const whole = 'a😀𠮷b rangeword あ😀い';
    const total = [...whole].length;
    rig.doc('range.txt', [{ text: whole, position: null }]);
    const running = await rig.run();
    const { id } = await fileOf(running, 'rangeword');

    const ranges: readonly (readonly [query: string, start: number, text: string])[] = [
      ['?start=1&length=1', 1, '😀'],
      ['?start=2&length=2', 2, '𠮷b'],
      ['?start=0&length=2', 0, 'a😀'],
      ['?length=3', 0, 'a😀𠮷'],
      [`?start=${total - 2}`, total - 2, '😀い'],
      [`?start=${total - 1}&length=1`, total - 1, 'い'],
      [`?start=${total - 2}&length=3`, total - 2, '😀い'],
      [`?start=0&length=${total}`, 0, whole],
      [`?start=0&length=${total + 100}`, 0, whole],
    ];
    for (const [query, start, text] of ranges) {
      expect(await okJson<TextBody>(await getText(running, id, query)), query).toMatchObject({ start, text, totalCharacters: total });
    }
    for (const query of [`?start=${total}`, `?start=${total}&length=1`, `?start=${total + 100}&length=5`]) {
      expect(await okJson<TextBody>(await getText(running, id, query)), query).toMatchObject({ text: '', totalCharacters: total });
    }
    for (const query of ['?start=-1', '?start=1.5', '?start=abc', '?length=0', '?length=-1', '?length=1.5', '?length=abc', '?start=0&length=0']) {
      expect((await errorOf(await getText(running, id, query), 400)).code, query).toBe('invalid-request');
    }
  });

  it('F-003/AC-28 返すことになる字数が上限ちょうどなら 200、1 字でも超えれば 413 で全体の字数だけを返す。範囲で上限以内にすれば 200', async () => {
    const exact = 'ten 😀😀あああa';
    const over = 'eleven 😀😀あい';
    expect([[...exact].length, [...over].length]).toEqual([10, 11]);
    rig.doc('exact.txt', [{ text: exact, position: null }]);
    rig.doc('over.txt', [{ text: over, position: null }]);
    const running = await rig.run({ FILETTO_TEXT_LIMIT_CHARACTERS: '10' });

    expect((await okJson<TextBody>(await getText(running, (await fileOf(running, 'ten')).id))).text).toBe(exact);

    const { id } = await fileOf(running, 'eleven');
    for (const query of ['', '?start=0', '?length=11', '?start=0&length=100']) {
      const response = await getText(running, id, query);
      expect(await response.clone().text(), query).not.toContain('eleven');
      expect(await errorOf(response, 413), query).toMatchObject({ code: 'text-too-large', totalCharacters: 11 });
    }
    const within: readonly (readonly [string, string])[] = [
      ['?length=10', 'eleven 😀😀あ'],
      ['?start=1', 'leven 😀😀あい'],
      ['?start=7&length=100', '😀😀あい'],
      ['?start=11', ''],
    ];
    for (const [query, text] of within) {
      expect(await okJson<TextBody>(await getText(running, id, query)), query).toMatchObject({ text, totalCharacters: 11 });
    }
  });

  it('F-003/AC-6 知らない id と、ゴミ箱に在るファイルの id は、text も content も 404。復元すると、同じ id でまた 200。同じ内容の別のファイルには影響しない', async () => {
    rig.put('a.txt', 'twinword');
    rig.put('b.txt', 'twinword');
    const running = await rig.run({}, FAST);
    const files = await filesOf(running, 'twinword');
    expect(files.map((file) => file.path)).toEqual(['a.txt', 'b.txt']);
    const [a, b] = files as [FoundFile, FoundFile];
    expect(a.id).not.toBe(b.id);
    for (const file of [a, b]) {
      expect(await okJson<TextBody>(await getText(running, file.id))).toMatchObject({ id: file.id, name: file.name, path: file.path, revision: a.revision, text: 'twinword' });
      expect((await bytesOf(await getContent(running, file.id))).toString()).toBe('twinword');
    }

    const known = await errorOf(await send(running, '/api/files?path=missing'), 404);
    const expectMissing = async (id: string): Promise<void> => {
      for (const response of [await getText(running, id), await getContent(running, id)]) {
        const error = await errorOf(response, 404);
        expect(error.code).toBe('not-found');
        expect(Object.keys(error).sort()).toEqual(Object.keys(known).sort());
      }
    };
    await expectMissing('no-such-id');
    await expectMissing(`${a.id}x`);

    const trashed = await okJson<{ id: string }>(await send(running, '/api/files?path=a.txt', 'DELETE'));
    await expectMissing(a.id);
    expect((await getText(running, b.id)).status).toBe(200);
    expect((await getContent(running, b.id)).status).toBe(200);

    await okJson(await send(running, `/api/trash/${encodeURIComponent(trashed.id)}/restore`, 'POST'));
    await vi.waitFor(async () => {
      expect(await okJson<TextBody>(await getText(running, a.id))).toMatchObject({ id: a.id, path: 'a.txt', text: 'twinword' });
      expect((await bytesOf(await getContent(running, a.id))).toString()).toBe('twinword');
    }, WAIT);
  });

  it('F-003/AC-13 抽出に失敗した・対象外の形式は 409(no-text)で理由を、処理待ちは 409(not-ready)を返す。原本はどれも返す(F-003/AC-18)', async () => {
    const reasons = ['timeout', 'crashed', 'error', 'empty', 'unsupported'] as const;
    for (const reason of reasons) rig.put(`${reason}.txt`, `word${reason}`);
    rig.put('waiting.txt', 'waitword');
    const running = await rig.run({}, FAST);
    const ids = new Map<string, string>();
    for (const reason of reasons) ids.set(reason, (await fileOf(running, `word${reason}`)).id);
    const waiting = await fileOf(running, 'waitword');

    for (const reason of reasons) {
      const content = `broken ${reason}`;
      rig.extracts(content, reason === 'unsupported' ? { status: 'unsupported' } : { status: 'failed', reason, message: 'for the test', durationMs: 1 });
      rig.put(`${reason}.txt`, content, NEWER);
    }
    for (const reason of reasons) {
      const id = ids.get(reason) ?? '';
      await vi.waitFor(async () => expect(await errorOf(await getText(running, id), 409)).toMatchObject({ code: 'no-text', reason }), WAIT);
      expect((await bytesOf(await getContent(running, id))).toString()).toBe(`broken ${reason}`);
    }

    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    rig.extracts('updated', async () => {
      await gate;
      return { status: 'ok', segments: [{ text: 'updated text', position: null }], usedOcr: false, durationMs: 1 };
    });
    rig.put('waiting.txt', 'updated', NEWER);
    try {
      await vi.waitFor(async () => expect((await errorOf(await getText(running, waiting.id), 409)).code).toBe('not-ready'), WAIT);
      expect((await bytesOf(await getContent(running, waiting.id))).toString()).toBe('updated');
    } finally {
      finish();
    }
    await vi.waitFor(async () => expect((await okJson<TextBody>(await getText(running, waiting.id))).text).toBe('updated text'), WAIT);
  });

  it('F-003/AC-13 revision が、いまの内容の版と同じなら 200、違えば 409(changed)。内容が変わった後は、新しい版だけが通る', async () => {
    rig.put('a.txt', 'beforeword');
    const running = await rig.run({}, FAST);
    const before = await fileOf(running, 'beforeword');
    const get = [getText, getContent] as const;
    for (const request of get) {
      expect((await request(running, before.id, withRevision(before.revision))).status).toBe(200);
      expect((await errorOf(await request(running, before.id, withRevision(`${before.revision}x`)), 409)).code).toBe('changed');
    }

    rig.put('a.txt', 'afterword', NEWER);
    await vi.waitFor(async () => expect((await filesOf(running, 'afterword')).map((file) => file.path)).toEqual(['a.txt']), WAIT);

    const after = await fileOf(running, 'afterword');
    expect(after.id).toBe(before.id);
    expect(after.revision).not.toBe(before.revision);
    for (const request of get) {
      expect((await request(running, before.id, withRevision(after.revision))).status).toBe(200);
      expect((await errorOf(await request(running, before.id, withRevision(before.revision)), 409)).code).toBe('changed');
    }
    expect((await okJson<TextBody>(await getText(running, before.id))).revision).toBe(after.revision);
  });

  it('F-003/AC-18 次の走査の前でも、content は、外で書き換えられた原本に 409(changed)、外で消された原本に 404、移動した原本に 200 を返す', async () => {
    rig.put('size.txt', 'sizeword');
    rig.put('time.txt', 'timeword old');
    rig.put('gone.txt', 'goneword');
    rig.put('moved.txt', 'movedword');
    rig.put('deleted.txt', 'deletedword');
    const running = await rig.run();
    const size = await fileOf(running, 'sizeword');
    const time = await fileOf(running, 'timeword');
    const gone = await fileOf(running, 'goneword');
    const moved = await fileOf(running, 'movedword');
    const deleted = await fileOf(running, 'deletedword');
    for (const file of [size, time, gone]) expect((await getContent(running, file.id, withRevision(file.revision))).status, file.path).toBe(200);

    rig.put('size.txt', 'sizeword and more');
    rig.put('time.txt', 'timeword new', NEWER);
    for (const [file, content] of [
      [size, 'sizeword and more'],
      [time, 'timeword new'],
    ] as const) {
      expect((await errorOf(await getContent(running, file.id, withRevision(file.revision)), 409)).code, file.path).toBe('changed');
      expect((await bytesOf(await getContent(running, file.id))).toString()).toBe(content);
    }

    fs.rmSync(path.join(rig.sourceDir, 'gone.txt'));
    expect((await errorOf(await getContent(running, gone.id), 404)).code).toBe('not-found');

    await okJson(await send(running, '/api/files/move', 'POST', { from: 'moved.txt', to: 'renamed.txt' }));
    expect(await okJson<TextBody>(await getText(running, moved.id))).toMatchObject({ id: moved.id, name: 'renamed.txt', path: 'renamed.txt', text: 'movedword' });
    const response = await getContent(running, moved.id, withRevision(moved.revision));
    expect(response.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''renamed.txt");
    expect((await bytesOf(response)).toString()).toBe('movedword');

    await okJson(await send(running, '/api/files?path=deleted.txt', 'DELETE'));
    expect((await errorOf(await getText(running, deleted.id), 404)).code).toBe('not-found');
    expect((await errorOf(await getContent(running, deleted.id), 404)).code).toBe('not-found');
  });

  it('F-003/AC-46 原本を 1 バイトも変えずに(F-003/AC-18)、どの名前と形式でも、画面で実行されないヘッダーを付けて返す', async () => {
    // Every byte value, sequences that are not UTF-8, and more than one read of a stream.
    const binary = Buffer.from(Array.from({ length: 300_000 }, (_, index) => (index * 7 + (index >> 8)) & 0xff));
    const html = '\uFEFF<!doctype html>\r\n<script>alert(1)</script> word0';
    const originals: (readonly [name: string, content: string | Uint8Array])[] = [
      ['page.html', html],
      ['image.bin', binary],
      ["報告 書 'a' (1)%41;=,.txt", 'word2'],
      ['改\u2028行\u0085と\u2029😀.txt', 'word3'],
    ];
    // Windows does not accept these characters in a name.
    if (process.platform !== 'win32') originals.push(['引"用\r\nX-Evil: 1.txt', 'word4']);
    rig.extracts(binary, { status: 'ok', segments: [{ text: 'word1', position: null }], usedOcr: false, durationMs: 1 });
    for (const [name, content] of originals) rig.put(name, content);
    const running = await rig.run();

    for (const [index, [name, content]] of originals.entries()) {
      const file = await fileOf(running, `word${index}`);
      expect(file.name).toBe(name);
      const response = await getContent(running, file.id);
      const expected = Buffer.from(content);

      expect(response.status, name).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-length')).toBe(String(expected.length));
      expect(response.headers.get('x-evil')).toBeNull();
      const encoded = /^attachment; filename\*=UTF-8''([!-~]+)$/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? '';
      expect(encoded).not.toMatch(/[",;=\\]/);
      expect(decodeURIComponent(encoded)).toBe(name);
      expect((await bytesOf(response)).equals(expected), name).toBe(true);
    }
  });

  it('F-003/AC-13 取り込みを始めていない・派生物の置き場を開けない・台帳を開けないとき、text は 503(search-unavailable)で、一覧は応答を続ける', async () => {
    rig.put('a.txt', 'apple');
    const first = await rig.run();
    const { id } = await fileOf(first, 'apple');
    expect((await getText(first, id)).status).toBe(200);
    await first.close();

    const expectUnavailable = async (running: Running): Promise<void> => {
      expect((await errorOf(await getText(running, id), 503)).code).toBe('search-unavailable');
      expect((await send(running, '/api/files?path=')).status).toBe(200);
      await running.close();
    };
    await expectUnavailable(await rig.run({}, HOUR, { ingestion: false }));

    const file = path.join(rig.root, 'not-a-directory');
    fs.writeFileSync(file, 'this is a file');
    await expectUnavailable(await rig.run({ FILETTO_DERIVED_PATH: file }));

    const brokenLore = path.join(rig.root, 'broken-lore');
    fs.mkdirSync(path.join(brokenLore, 'filetto.db'), { recursive: true });
    await expectUnavailable(await rig.run({ FILETTO_LORE_PATH: brokenLore }));
  });
});
