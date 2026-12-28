import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contentHashOf, DerivedStoreError, openDerivedStore } from '../../src/derived/index.js';
import type { DerivedRecord, DerivedStatus, DerivedStore, Segment } from '../../src/derived/index.js';

type PutInput = Omit<DerivedRecord, 'processedAt'>;

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_0 = '0123456789abcdef'.repeat(4);

const DB_FILES = ['derived.db', 'derived.db-shm', 'derived.db-wal'];

function segment(text: string): Segment {
  return { text, position: { kind: 'line', line: 1 } };
}

function record(contentHash: string, overrides: Partial<PutInput> = {}): PutInput {
  return {
    contentHash,
    status: 'ok',
    segments: [segment('text')],
    versions: { extractor: 'xberg 1.5.5' },
    notes: {},
    ...overrides,
  };
}

function expectStoreError(call: () => unknown): void {
  let caught: unknown;
  let returned = false;
  try {
    call();
    returned = true;
  } catch (error) {
    caught = error;
  }
  expect(returned, 'the call must fail, but it succeeded').toBe(false);
  expect(caught).toBeInstanceOf(DerivedStoreError);
}

/** Every entry under root (root itself included) with its mtime and, for files, its content. */
function snapshot(root: string): ReadonlyArray<readonly [string, bigint, string | null]> {
  const names = ['.', ...(fs.readdirSync(root, { recursive: true }) as string[]).sort()];
  return names.map((name) => {
    const target = path.join(root, name);
    const stat = fs.statSync(target, { bigint: true });
    return [name, stat.mtimeNs, stat.isFile() ? fs.readFileSync(target, 'hex') : null] as const;
  });
}

describe('派生物の保存(openDerivedStore)', () => {
  let tempRoot: string;
  let derivedPath: string;
  let opened: DerivedStore[];

  function open(clock?: () => Date): DerivedStore {
    const store = openDerivedStore(clock === undefined ? { derivedPath } : { derivedPath, clock });
    opened.push(store);
    return store;
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-derived-')));
    derivedPath = path.join(tempRoot, 'derived');
    opened = [];
  });

  afterEach(() => {
    for (const store of opened) {
      try {
        store.close();
      } catch {
        // cleanup only
      }
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('contentHashOf', () => {
    it.each([
      ['空の内容', '', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
      ["'abc'", 'abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ])('F-002/AC-2 %s の SHA-256 を、16 進の小文字 64 桁で返す', (_label, content, expected) => {
      expect(contentHashOf(new TextEncoder().encode(content))).toBe(expected);
    });
  });

  describe('置き場', () => {
    it('F-002/AC-1 親も無いディレクトリを作り、その中に derived.db と SQLite の補助のファイルだけを置く', () => {
      derivedPath = path.join(tempRoot, 'missing', 'parent', 'derived');

      const store = open();
      store.put(record(HASH_A));

      const whileOpen = fs.readdirSync(derivedPath);
      expect(whileOpen).toContain('derived.db');
      expect(whileOpen.filter((name) => !DB_FILES.includes(name))).toEqual([]);
      expect(fs.statSync(path.join(derivedPath, 'derived.db')).isFile()).toBe(true);

      store.close();

      const afterClose = fs.readdirSync(derivedPath);
      expect(afterClose).toContain('derived.db');
      expect(afterClose.filter((name) => !DB_FILES.includes(name))).toEqual([]);
      expect(fs.readdirSync(path.join(tempRoot, 'missing', 'parent'))).toEqual(['derived']);
      expect(fs.readdirSync(path.join(tempRoot, 'missing'))).toEqual(['parent']);
    });

    it('F-002/AC-1 隣の原本ディレクトリの中身と更新時刻は、開く・put・delete・close の前後で変わらない', () => {
      const sourcePath = path.join(tempRoot, 'source');
      fs.mkdirSync(path.join(sourcePath, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(sourcePath, 'a.txt'), 'a');
      fs.writeFileSync(path.join(sourcePath, 'sub', '日本語.md'), '# 見出し');
      const past = new Date('2020-01-02T03:04:05.000Z');
      for (const name of ['a.txt', path.join('sub', '日本語.md'), 'sub', '.']) {
        fs.utimesSync(path.join(sourcePath, name), past, past);
      }
      const before = snapshot(sourcePath);

      const store = open();
      expect(snapshot(sourcePath)).toEqual(before);
      store.put(record(HASH_A));
      expect(snapshot(sourcePath)).toEqual(before);
      store.delete(HASH_A);
      expect(snapshot(sourcePath)).toEqual(before);
      store.close();
      expect(snapshot(sourcePath)).toEqual(before);
    });

    it('F-002/AC-1 derived.db の場所に同じ名前のディレクトリが在ると、DerivedStoreError', () => {
      fs.mkdirSync(path.join(derivedPath, 'derived.db'), { recursive: true });

      expectStoreError(() => open());
    });
  });

  describe('put と get', () => {
    const full: PutInput = {
      contentHash: HASH_0,
      status: 'ok',
      segments: [
        { text: '日本語の本文\n2 行目\r\n\tタブ', position: { kind: 'page', page: 3, bbox: [0, 1.5, -20.25, 300] } },
        { text: '絵文字 👨‍👩‍👧 𠮷', position: { kind: 'cell', sheet: '売上 "Q1"', cell: 'B2', row: 2 } },
        { text: '', position: null },
      ],
      versions: { extractor: 'xberg 1.5.5', ocr: 'モデル 2' },
      notes: { cause: '一部だけ', remaining: 12, ok: false, none: null, list: ['a', 1], nested: { 字: '\n' } },
    };

    it('F-002/AC-2 put した record を、すべての欄で同じ値のまま返し、processedAt は clock の時刻', () => {
      const now = new Date('2026-12-28T01:02:03.456Z');
      const store = open(() => now);

      store.put(full);

      expect(store.get(HASH_0)).toEqual({ ...full, processedAt: now.toISOString() });
      expect(store.has(HASH_0)).toBe(true);
    });

    it('F-002/AC-2 processedAt は、開いたときではなく put のときの時刻', () => {
      let now = new Date('2026-01-01T00:00:00.000Z');
      const store = open(() => now);
      now = new Date('2026-02-03T04:05:06.789Z');

      store.put(record(HASH_A));
      now = new Date('2026-12-31T00:00:00.000Z');

      expect(store.get(HASH_A)?.processedAt).toBe('2026-02-03T04:05:06.789Z');
    });

    it.each(['ok', 'unreadable', 'failed', 'unsupported'] as const satisfies readonly DerivedStatus[])(
      'F-002/AC-2 status %s と空の segments を、そのまま返す',
      (status) => {
        const store = open();

        store.put(record(HASH_A, { status, segments: [], versions: {}, notes: {} }));

        expect(store.get(HASH_A)).toMatchObject({ contentHash: HASH_A, status, segments: [], versions: {}, notes: {} });
      },
    );

    it('F-002/AC-2 segments の順を保つ', () => {
      const texts = Array.from({ length: 12 }, (_, index) => `段落 ${12 - index}`);
      const store = open();

      store.put(record(HASH_A, { segments: texts.map(segment) }));

      expect(store.get(HASH_A)?.segments.map(({ text }) => text)).toEqual(texts);
    });

    it('F-002/AC-2 無い hash の get は undefined、has は false', () => {
      const store = open();
      store.put(record(HASH_A));

      expect(store.get(HASH_B)).toBeUndefined();
      expect(store.has(HASH_B)).toBe(false);
    });

    it('F-002/AC-2 閉じて開き直しても残っている', () => {
      const now = new Date('2026-12-28T01:02:03.456Z');
      const first = open(() => now);
      first.put(full);
      first.close();

      const second = open(() => new Date('2030-01-01T00:00:00.000Z'));

      expect(second.get(HASH_0)).toEqual({ ...full, processedAt: now.toISOString() });
      expect(second.has(HASH_0)).toBe(true);
      expect(second.hashes()).toEqual([HASH_0]);
    });
  });

  describe('同じ内容', () => {
    it('F-002/AC-4 同じ hash で 2 回 put すると、後のものへ丸ごと置き換わり、1 件だけ在る', () => {
      let now = new Date('2026-01-01T00:00:00.000Z');
      const store = open(() => now);
      store.put(
        record(HASH_A, {
          segments: [segment('一'), segment('二'), segment('三')],
          versions: { extractor: 'old', ocr: 'old' },
          notes: { first: true },
        }),
      );

      now = new Date('2026-01-02T00:00:00.000Z');
      const later = record(HASH_A, {
        status: 'failed',
        segments: [{ text: '新', position: null }],
        versions: { extractor: 'new' },
        notes: { second: true },
      });
      store.put(later);

      expect(store.get(HASH_A)).toEqual({ ...later, processedAt: now.toISOString() });
      expect(store.hashes()).toEqual([HASH_A]);
    });
  });

  describe('違う内容', () => {
    it('F-002/AC-2 違う hash は互いに影響せず、hashes は昇順', () => {
      const store = open();
      expect(store.hashes()).toEqual([]);

      store.put(record(HASH_B, { segments: [segment('B')] }));
      store.put(record(HASH_0, { segments: [segment('0')] }));
      store.put(record(HASH_A, { segments: [segment('A')] }));

      expect(store.hashes()).toEqual([HASH_0, HASH_A, HASH_B]);
      expect(store.get(HASH_0)?.segments).toEqual([segment('0')]);
      expect(store.get(HASH_A)?.segments).toEqual([segment('A')]);
      expect(store.get(HASH_B)?.segments).toEqual([segment('B')]);
    });

    it('F-002/AC-2 delete は対象だけを消して true、もう一度は false。開き直しても出てこない', () => {
      const store = open();
      store.put(record(HASH_A, { segments: [segment('A')] }));
      store.put(record(HASH_B, { segments: [segment('B')] }));

      expect(store.delete(HASH_A)).toBe(true);

      expect(store.get(HASH_A)).toBeUndefined();
      expect(store.has(HASH_A)).toBe(false);
      expect(store.hashes()).toEqual([HASH_B]);
      expect(store.get(HASH_B)?.segments).toEqual([segment('B')]);
      expect(store.delete(HASH_A)).toBe(false);
      store.close();

      const reopened = open();
      expect(reopened.get(HASH_A)).toBeUndefined();
      expect(reopened.has(HASH_A)).toBe(false);
      expect(reopened.hashes()).toEqual([HASH_B]);
      expect(reopened.get(HASH_B)?.segments).toEqual([segment('B')]);
    });
  });

  describe('保存できない値', () => {
    it.each([
      ['空文字', ''],
      ['63 桁', 'a'.repeat(63)],
      ['65 桁', 'a'.repeat(65)],
      ['大文字', 'A'.repeat(64)],
      ['16 進でない字', `${'a'.repeat(63)}g`],
      ['末尾に改行', `${'a'.repeat(64)}\n`],
    ])('F-002/AC-2 contentHash が 16 進の小文字 64 桁でない(%s)put は DerivedStoreError で、何も保存しない', (_label, hash) => {
      const store = open();

      expectStoreError(() => store.put(record(hash)));

      expect(store.hashes()).toEqual([]);
    });

    it.each([
      ['Uint8Array', new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
      ['Buffer', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
      ['数値', 1],
      ['null', null],
      ['undefined', undefined],
    ] as ReadonlyArray<readonly [string, unknown]>)(
      'F-002/AC-6 segments の text が文字列でない(%s)put は DerivedStoreError で、何も保存しない',
      (_label, text) => {
        const store = open();
        const invalid = { text, position: null } as unknown as Segment;

        // A valid segment comes first, so a partial write would be visible.
        expectStoreError(() => store.put(record(HASH_A, { segments: [segment('正しい'), invalid] })));

        expect(store.hashes()).toEqual([]);
        expect(store.has(HASH_A)).toBe(false);
        expect(store.get(HASH_A)).toBeUndefined();
      },
    );
  });
});
