import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentHashOf } from '../../src/derived/index.js';
import type { Position, Segment } from '../../src/derived/index.js';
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

type Location =
  | { readonly status: 'known'; readonly label: string; readonly positions: readonly Position[]; readonly range: { readonly start: number; readonly length: number } }
  | { readonly status: 'unknown' };

interface Note {
  readonly code: string;
  readonly message: string;
  readonly location: Location;
}

interface Hit {
  readonly text: string;
  readonly files: readonly { readonly id: string; readonly name: string; readonly path: string }[];
  readonly location: Location;
  readonly notes: readonly Note[];
}

/** The table of this test, so that a change of the bundled wording does not matter here. */
const TABLE = {
  notes: { unreadable: '{where}の文字を読めませんでした', 'glyph-remaining': '{where}に直せなかった字が在ります' },
  positions: { 'page-box': '{page}ページ', 'image-quad': '画像の中', 'sheet-cell': 'シート「{sheet}」の{row}行目', slide: 'スライド{slide}', ordinal: '{index+1}番目の段落' },
};
/** Not in CP932, and no Japanese form (a surrogate pair) */
const REMAINING = '\u{20BB7}';
const UNKNOWN = { status: 'unknown' };

const page = (number: number): Position => ({ kind: 'page-box', page: number, box: [10, 20.5, 300, 40] });
const lengthOf = (text: string): number => [...text].length;

async function hitsOf(running: Running, keyword: string): Promise<readonly Hit[]> {
  return (await okJson<{ hits: Hit[] }>(await send(running, `/api/search?q=${encodeURIComponent(keyword)}`))).hits;
}

/** The only hit of a keyword that is in one chunk. */
async function hitOf(running: Running, keyword: string): Promise<Hit> {
  const hits = await hitsOf(running, keyword);
  expect(hits, keyword).toHaveLength(1);
  return hits[0] as Hit;
}

function noteOf(hit: Hit, code: string): Note {
  const notes = hit.notes.filter((note) => note.code === code);
  expect(notes, code).toHaveLength(1);
  return notes[0] as Note;
}

/** Reads the range of a location through GET /api/documents/{id}/text. */
async function textAt(running: Running, hit: Hit, location: Location): Promise<string> {
  if (location.status !== 'known') throw new Error('the location must be known');
  const { start: from, length } = location.range;
  const id = encodeURIComponent(hit.files[0]?.id ?? '');
  return (await okJson<{ text: string }>(await send(running, `/api/documents/${id}/text?start=${from}&length=${length}`))).text;
}

describe('候補の付記と位置(GET /api/search の location と notes)', () => {
  let rig: Rig;
  let tablePath: string;

  beforeEach(() => {
    rig = new Rig();
    tablePath = path.join(rig.root, 'messages.json');
    fs.writeFileSync(tablePath, JSON.stringify(TABLE));
  });

  afterEach(async () => {
    await rig.dispose();
  });

  it('F-003/AC-35 どの種類の位置も、抽出器の返した値のまま、名前と、抽出テキストの中の範囲を付けて返す(F-003/AC-37)', async () => {
    const kinds: readonly (readonly [position: Position, label: string])[] = [
      [page(3), '3ページ'],
      [{ kind: 'image-quad', quad: [1, 2, 30, 2, 30, 14.5, 1, 14] }, '画像の中'],
      [{ kind: 'sheet-cell', sheet: '売上', row: 12, columns: [1, 3] }, 'シート「売上」の12行目'],
      // The value is inserted as it is, and is not read as a pattern again.
      [{ kind: 'sheet-cell', sheet: '$& {row}', row: 2, columns: [1] }, 'シート「$& {row}」の2行目'],
      [{ kind: 'slide', slide: 2 }, 'スライド2'],
      [{ kind: 'ordinal', index: 0 }, '1番目の段落'],
      [{ kind: 'ordinal', index: 9 }, '10番目の段落'],
      [{ kind: 'mystery-place', number: 5 }, 'mystery-place'],
    ];
    for (const [index, [position]] of kinds.entries()) {
      rig.doc(`${index}.txt`, [
        { text: '前置き😀', position: null },
        { text: `本文 kind${index} です`, position },
      ]);
    }
    const running = await rig.run({ FILETTO_NOTE_MESSAGES_PATH: tablePath });

    for (const [index, [position, label]] of kinds.entries()) {
      const hit = await hitOf(running, `kind${index}`);
      const text = `本文 kind${index} です`;
      expect(hit.location).toEqual({ status: 'known', label, positions: [position], range: { start: lengthOf('前置き😀\n'), length: lengthOf(text) } });
      expect(await textAt(running, hit, hit.location)).toBe(text);
      expect(hit.notes).toEqual([]);
      expect(typeof hit.files[0]?.id).toBe('string');
    }
  });

  it('F-003/AC-35 位置は、取れている部分だけを並べ、範囲は最初の部分の始まりから最後の部分の終わりまで。1 つも取れていなければ unknown(F-003/AC-38)', async () => {
    rig.doc('partial.txt', [
      { text: '頭 partialword', position: null },
      { text: '一つめ', position: page(1) },
      { text: '間😀', position: null },
      { text: '二つ', position: page(2) },
      { text: 'め', position: { kind: 'page-box', page: 2, box: [0, 1, 2, 3] }, continues: true },
      { text: '末尾', position: null },
    ]);
    // The blank part has no characters to search, but the range must still point at the last part.
    rig.doc('blank.txt', [
      { text: 'blankword', position: null },
      { text: '  ', position: null },
      { text: '指す部分', position: page(4) },
    ]);
    // The chunk has no row headings, but the extracted text does.
    rig.doc('sheet.xlsx', [
      { text: '売上 行2: sheetword 10', position: { kind: 'sheet-cell', sheet: '売上', row: 2, columns: [1, 2] } },
      { text: '売上 行3: 合計 20', position: { kind: 'sheet-cell', sheet: '売上', row: 3, columns: [1, 2] } },
    ]);
    rig.doc('nowhere.txt', [
      { text: 'nowhereword', position: null },
      { text: '位置なし', position: null },
    ]);
    const running = await rig.run({ FILETTO_NOTE_MESSAGES_PATH: tablePath });

    const partial = await hitOf(running, 'partialword');
    const pointed = '一つめ\n間😀\n二つめ';
    expect(partial.location).toEqual({
      status: 'known',
      label: '1ページ',
      positions: [page(1), page(2), { kind: 'page-box', page: 2, box: [0, 1, 2, 3] }],
      range: { start: lengthOf('頭 partialword\n'), length: lengthOf(pointed) },
    });
    expect(await textAt(running, partial, partial.location)).toBe(pointed);

    const blank = await hitOf(running, 'blankword');
    expect(blank.location).toMatchObject({ status: 'known', positions: [page(4)] });
    expect(await textAt(running, blank, blank.location)).toBe('指す部分');

    const sheet = await hitOf(running, 'sheetword');
    expect(sheet.location).toMatchObject({ status: 'known', label: 'シート「売上」の2行目' });
    expect(await textAt(running, sheet, sheet.location)).toBe('売上 行2: sheetword 10\n売上 行3: 合計 20');

    expect((await hitOf(running, 'nowhereword')).location).toEqual(UNKNOWN);
  });

  it('F-003/AC-35 長い文書では、一致したチャンクに掛かる部分だけの位置を返す。残った字の付記は、チャンクに依らず、その字の在る部分を指す(F-003/AC-36)', async () => {
    const parts = ['alpha 😀😀😀😀ああああああ', 'いいいいい beta いいいいいいいいいいいいいい', `gamma ${REMAINING}ううううううううう`] as const;
    expect(parts.map(lengthOf)).toEqual([16, 25, 16]);
    rig.doc(
      'long.pdf',
      parts.map((text, index) => ({ text, position: page(index + 1) })),
    );
    // Chunks: [0, 20), [20, 40), [40, 59). The parts are at 0, 17 and 43.
    const running = await rig.run({ FILETTO_NOTE_MESSAGES_PATH: tablePath, FILETTO_CHUNK_CHARACTERS: '20', FILETTO_CHUNK_OVERLAP_CHARACTERS: '0' });

    const cases: readonly (readonly [keyword: string, label: string, positions: readonly Position[], range: { start: number; length: number }, text: string])[] = [
      ['alpha', '1ページ', [page(1), page(2)], { start: 0, length: 42 }, `${parts[0]}\n${parts[1]}`],
      ['beta', '2ページ', [page(2)], { start: 17, length: 25 }, parts[1]],
      ['gamma', '2ページ', [page(2), page(3)], { start: 17, length: 42 }, `${parts[1]}\n${parts[2]}`],
    ];
    for (const [keyword, label, positions, range, text] of cases) {
      const hit = await hitOf(running, keyword);
      expect(hit.location, keyword).toEqual({ status: 'known', label, positions, range });
      expect(await textAt(running, hit, hit.location)).toBe(text);
      expect(noteOf(hit, 'glyph-remaining')).toEqual({
        code: 'glyph-remaining',
        message: 'long.pdf の3ページに直せなかった字が在ります',
        location: { status: 'known', label: '3ページ', positions: [page(3)], range: { start: 43, length: 16 } },
      });
    }
  });

  it('F-003/AC-36 残った字の付記は、その字を含む部分だけを指す。直せた字は含めない。位置が取れていなければ unknown で、文言はファイル名だけ(F-003/AC-38)', async () => {
    rig.doc('資料/字形.pdf', [
      { text: '項目 glyphword', position: page(1) },
      { text: `${REMAINING}野家`, position: page(2) },
      { text: '项目を直した', position: page(3) },
      { text: `${REMAINING}田`, position: page(4) },
    ]);
    rig.doc('lost.pdf', [
      { text: 'lostword', position: page(1) },
      { text: `${REMAINING}野家`, position: null },
    ]);
    rig.doc('fixed.pdf', [{ text: '项目 fixedword', position: page(1) }]);
    const running = await rig.run({ FILETTO_NOTE_MESSAGES_PATH: tablePath });

    const glyph = await hitOf(running, 'glyphword');
    const pointed = `${REMAINING}野家\n項目を直した\n${REMAINING}田`;
    expect(glyph.notes).toEqual([
      {
        code: 'glyph-remaining',
        message: '字形.pdf の2ページに直せなかった字が在ります',
        location: { status: 'known', label: '2ページ', positions: [page(2), page(4)], range: { start: lengthOf('項目 glyphword\n'), length: lengthOf(pointed) } },
      },
    ]);
    expect(await textAt(running, glyph, noteOf(glyph, 'glyph-remaining').location)).toBe(pointed);

    const lost = await hitOf(running, 'lostword');
    expect(lost.location).toMatchObject({ status: 'known', positions: [page(1)] });
    expect(lost.notes).toEqual([{ code: 'glyph-remaining', message: 'lost.pdfに直せなかった字が在ります', location: UNKNOWN }]);

    expect((await hitOf(running, 'fixedword')).notes).toEqual([]);
  });

  it('F-003/AC-11 読み取れなかった文書の付記は、いつも位置が unknown で、文言は先頭のファイル名だけを差し込む。2 種類の付記は両方付く', async () => {
    const twin: ExtractionResult = { status: 'unreadable', segments: [{ text: `twinword ${REMAINING}`, position: page(1) }], usedOcr: true, durationMs: 1 };
    rig.extracts('the same bytes', twin);
    rig.put('b/first.png', 'the same bytes');
    rig.put('a/$& last.png', 'the same bytes');
    const running = await rig.run({ FILETTO_NOTE_MESSAGES_PATH: tablePath });

    const hit = await hitOf(running, 'twinword');
    expect(hit.files.map((file) => file.path)).toEqual(['a/$& last.png', 'b/first.png']);
    expect(new Set(hit.files.map((file) => file.id)).size).toBe(2);
    expect(hit.location).toMatchObject({ status: 'known', positions: [page(1)] });
    expect(hit.notes).toHaveLength(2);
    expect(noteOf(hit, 'unreadable')).toEqual({ code: 'unreadable', message: '$& last.pngの文字を読めませんでした', location: UNKNOWN });
    expect(noteOf(hit, 'glyph-remaining')).toMatchObject({ message: '$& last.png の1ページに直せなかった字が在ります', location: { status: 'known', positions: [page(1)] } });
  });
});
