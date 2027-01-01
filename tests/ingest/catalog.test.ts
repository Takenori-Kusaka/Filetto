import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openFileKeys, openFileMover } from '../../src/files/index.js';
import type { FileKeys } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import { openCatalog } from '../../src/ingest/index.js';
import type { Catalog, CatalogFile, ScanReport } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

const SECOND_MS = 1000;
const HOUR_MS = 60 * 60 * SECOND_MS;
const START = Date.parse('2026-03-01T12:00:00.000Z');
/** Modification time of files that were finished long before the scan */
const OLD = START - 5 * HOUR_MS;
const NEWER = START - 3 * HOUR_MS;

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

function pathsOf(files: readonly CatalogFile[]): string[] {
  return files.map((file) => file.path);
}

/** The order inside each list of the report is not promised, so it is normalised here. */
function changesOf(report: ScanReport): Record<string, unknown> {
  return {
    added: sorted(report.added),
    updated: sorted(report.updated),
    removed: sorted(report.removed),
    moved: report.moved.map((move) => `${move.from} -> ${move.to}`).sort(),
    deferred: sorted(report.deferred),
    failed: sorted(report.failed.map((failure) => failure.path)),
  };
}

const NO_CHANGES = { added: [], updated: [], removed: [], moved: [], deferred: [], failed: [] };

describe('原本の走査と処理待ちの列(openCatalog)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledgerPath: string;
  let ledger: Ledger;
  let ledgers: Ledger[];
  let source: SourceRoot;
  let now: number;
  /** Paths passed to openRead, in order */
  let reads: string[];
  /** Replaces the reading of one path; undefined falls back to the real file */
  let intercept: (relativePath: string) => Promise<Readable> | undefined;

  function absolute(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  function put(relativePath: string, content: string | Uint8Array, modifiedAt = OLD): void {
    const target = absolute(relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    touch(relativePath, modifiedAt);
  }

  function touch(relativePath: string, modifiedAt: number): void {
    fs.utimesSync(absolute(relativePath), new Date(modifiedAt), new Date(modifiedAt));
  }

  function remove(relativePath: string): void {
    fs.rmSync(absolute(relativePath));
  }

  /** Moves outside Filetto. A rename keeps the modification time. */
  function rename(from: string, to: string): void {
    fs.mkdirSync(path.dirname(absolute(to)), { recursive: true });
    fs.renameSync(absolute(from), absolute(to));
  }

  function newLedger(): Ledger {
    const opened = openLedger({ path: ledgerPath });
    ledgers.push(opened);
    return opened;
  }

  function open(options: { fileKeys?: FileKeys; settleMs?: number } = {}): Catalog {
    return openCatalog({ source, ledger, clock: () => new Date(now), ...options });
  }

  /** Closes the ledger and opens the same database again, as a restart does. */
  function reopen(): Catalog {
    ledger.close();
    ledger = newLedger();
    return open();
  }

  /** Completes everything that waits and returns the contents in the order they came out. */
  function drain(catalog: Catalog): string[] {
    const order: string[] = [];
    for (let guard = 0; guard < 100; guard += 1) {
      const item = catalog.next();
      if (item === undefined) return order;
      order.push(item.contentHash);
      catalog.complete(item.contentHash);
    }
    throw new Error('the queue does not get empty');
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-catalog-')));
    sourceDir = path.join(tempRoot, 'source');
    ledgerPath = path.join(tempRoot, 'ledger.db');
    fs.mkdirSync(sourceDir);
    ledgers = [];
    ledger = newLedger();
    now = START;
    reads = [];
    intercept = () => undefined;
    const real = await openSourceRoot(sourceDir);
    source = {
      ...real,
      openRead(relativePath: string): Promise<Readable> {
        reads.push(relativePath);
        return intercept(relativePath) ?? real.openRead(relativePath);
      },
    };
  });

  afterEach(() => {
    for (const opened of ledgers) opened.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[1] 最初の走査', () => {
    it('F-002/AC-42 入れ子の中も含むすべてのファイルが added に入り、files() に大きさ・更新時刻・SHA-256 で並ぶ', async () => {
      const large = Buffer.alloc(300_000, 'filetto-0123456789');
      const contents: Record<string, string | Uint8Array> = {
        'readme.txt': 'hello\n',
        'docs/sub/deep/c.txt': 'deep content\n',
        'docs/empty.txt': '',
        'docs/large.bin': large,
        '資料/報告書 2026 年度.txt': '日本語の内容\n',
        'photos/🎉 party.txt': 'emoji\n',
      };
      for (const [relativePath, content] of Object.entries(contents)) put(relativePath, content);
      touch('readme.txt', NEWER);
      fs.mkdirSync(absolute('empty-folder'));
      const catalog = open();

      const report = await catalog.scan();

      const expectedPaths = sorted(Object.keys(contents));
      expect(changesOf(report)).toEqual({ ...NO_CHANGES, added: expectedPaths });
      expect(report.startedAt).toBe(new Date(START).toISOString());
      expect(catalog.files()).toEqual(
        expectedPaths.map((relativePath) => {
          const content = contents[relativePath] ?? '';
          return {
            path: relativePath,
            contentHash: sha256(content),
            size: Buffer.byteLength(content),
            modifiedAt: new Date(relativePath === 'readme.txt' ? NEWER : OLD).toISOString(),
          };
        }),
      );
    });

    it('F-002/AC-42 files() は、フォルダごとではなく path の全体の昇順で並ぶ', async () => {
      for (const relativePath of ['a/b.txt', 'a.txt', 'a-1.txt', 'b.txt', 'a/a.txt']) put(relativePath, relativePath);
      const catalog = open();

      await catalog.scan();

      expect(pathsOf(catalog.files())).toEqual(['a-1.txt', 'a.txt', 'a/a.txt', 'a/b.txt', 'b.txt']);
    });

    it('F-002/AC-42 filesOf は、その内容を持つファイルだけを path の昇順で返す', async () => {
      put('z.txt', 'same');
      put('docs/a.txt', 'same');
      put('other.txt', 'other');
      const catalog = open();

      await catalog.scan();

      expect(pathsOf(catalog.filesOf(sha256('same')))).toEqual(['docs/a.txt', 'z.txt']);
      expect(catalog.filesOf(sha256('unknown'))).toEqual([]);
    });
  });

  describe('[2] 変化が無い走査', () => {
    it('F-002/AC-42 報告は全部が空で、大きさと更新時刻が同じファイルは読まない', async () => {
      put('a.txt', 'a');
      put('docs/b.txt', 'b');
      put('empty.txt', '');
      const catalog = open();
      await catalog.scan();
      expect(reads.length).toBeGreaterThan(0);
      const before = catalog.files();
      reads = [];
      now += HOUR_MS;

      const report = await catalog.scan();

      expect(changesOf(report)).toEqual(NO_CHANGES);
      expect(reads).toEqual([]);
      expect(catalog.files()).toEqual(before);
    });

    it('F-002/AC-42 開き直した後の走査でも、変わらないファイルは読まない', async () => {
      put('a.txt', 'a');
      await open().scan();
      reads = [];

      const report = await reopen().scan();

      expect(changesOf(report)).toEqual(NO_CHANGES);
      expect(reads).toEqual([]);
    });
  });

  describe('[3] 書き換え', () => {
    it.each([
      ['大きさだけが違う', 'longer content', OLD],
      ['更新時刻だけが違う(内容は同じ長さで別)', 'AFTER!', NEWER],
    ] as const)(
      'F-002/AC-22 %s書き換えは updated に入り、新しい hash で処理待ちになり、ほかのファイルは処理済みのまま',
      async (_label, content, modifiedAt) => {
        put('a.txt', 'before');
        put('b.txt', 'other');
        const catalog = open();
        await catalog.scan();
        drain(catalog);

        put('a.txt', content, modifiedAt);
        const report = await catalog.scan();

        expect(changesOf(report)).toEqual({ ...NO_CHANGES, updated: ['a.txt'] });
        expect(catalog.files()[0]).toEqual({
          path: 'a.txt',
          contentHash: sha256(content),
          size: Buffer.byteLength(content),
          modifiedAt: new Date(modifiedAt).toISOString(),
        });
        expect(catalog.isPending('a.txt')).toBe(true);
        expect(catalog.isPending('b.txt')).toBe(false);
        expect(catalog.pendingCount()).toBe(1);
        expect(drain(catalog)).toEqual([sha256(content)]);
      },
    );

    it('F-002/AC-42 更新時刻だけが変わって内容が同じなら、報告に入らず、処理待ちにならず、次の走査では読まない', async () => {
      put('a.txt', 'content');
      const catalog = open();
      await catalog.scan();
      drain(catalog);

      touch('a.txt', NEWER);
      const report = await catalog.scan();
      expect(changesOf(report)).toEqual(NO_CHANGES);
      expect(catalog.isPending('a.txt')).toBe(false);
      expect(catalog.next()).toBeUndefined();

      reads = [];
      expect(changesOf(await catalog.scan())).toEqual(NO_CHANGES);
      expect(reads).toEqual([]);
    });
  });

  describe('[4] 削除', () => {
    it('F-002/AC-42 消えたファイルは removed に入り、files() と処理待ちの列から消える', async () => {
      put('a.txt', 'a');
      put('docs/b.txt', 'b');
      const catalog = open();
      await catalog.scan();

      remove('a.txt');
      const report = await catalog.scan();

      expect(changesOf(report)).toEqual({ ...NO_CHANGES, removed: ['a.txt'] });
      expect(pathsOf(catalog.files())).toEqual(['docs/b.txt']);
      expect(catalog.filesOf(sha256('a'))).toEqual([]);
      expect(catalog.pendingCount()).toBe(1);
      expect(drain(catalog)).toEqual([sha256('b')]);
    });

    it('F-002/AC-42 フォルダごと消えると、中のファイルがすべて removed に入る', async () => {
      put('docs/a.txt', 'a');
      put('docs/sub/b.txt', 'b');
      put('c.txt', 'c');
      const catalog = open();
      await catalog.scan();

      fs.rmSync(absolute('docs'), { recursive: true });
      const report = await catalog.scan();

      expect(changesOf(report)).toEqual({ ...NO_CHANGES, removed: ['docs/a.txt', 'docs/sub/b.txt'] });
      expect(pathsOf(catalog.files())).toEqual(['c.txt']);
    });

    it('F-002/AC-42 処理待ちの内容をほかのファイルが持っていれば、1 件が消えても列に残る', async () => {
      put('a.txt', 'same');
      put('b.txt', 'same');
      const catalog = open();
      await catalog.scan();

      remove('a.txt');
      await catalog.scan();

      expect(catalog.next()?.contentHash).toBe(sha256('same'));
      expect(catalog.next()?.file.path).toBe('b.txt');
      expect(catalog.pendingCount()).toBe(1);
    });
  });

  describe('[5] 移動', () => {
    it('F-002/AC-3 消えたファイルと同じ内容の新しいファイルが 1 件ずつなら moved に入り、処理済みなら処理待ちにならない', async () => {
      put('a.txt', 'moving');
      put('b.txt', 'staying');
      const catalog = open();
      await catalog.scan();
      drain(catalog);

      rename('a.txt', 'archive/2026/renamed.txt');
      const report = await catalog.scan();

      expect(changesOf(report)).toEqual({ ...NO_CHANGES, moved: ['a.txt -> archive/2026/renamed.txt'] });
      expect(pathsOf(catalog.files())).toEqual(['archive/2026/renamed.txt', 'b.txt']);
      expect(pathsOf(catalog.filesOf(sha256('moving')))).toEqual(['archive/2026/renamed.txt']);
      expect(catalog.isPending('archive/2026/renamed.txt')).toBe(false);
      expect(catalog.pendingCount()).toBe(0);
      expect(catalog.next()).toBeUndefined();
    });

    it('F-002/AC-3 処理待ちのまま移動したファイルは、新しいパスで処理待ちに残る', async () => {
      put('a.txt', 'moving');
      const catalog = open();
      await catalog.scan();

      rename('a.txt', 'docs/a.txt');
      await catalog.scan();

      expect(catalog.next()).toMatchObject({ contentHash: sha256('moving'), file: { path: 'docs/a.txt' } });
      expect(catalog.isPending('docs/a.txt')).toBe(true);
      expect(catalog.pendingCount()).toBe(1);
    });

    it('F-002/AC-42 フォルダの名前が変わると、内容の異なる中のファイルがそれぞれ moved に入る', async () => {
      put('docs/a.txt', 'a');
      put('docs/sub/b.txt', 'b');
      const catalog = open();
      await catalog.scan();

      fs.renameSync(absolute('docs'), absolute('papers'));
      const report = await catalog.scan();

      expect(changesOf(report)).toEqual({
        ...NO_CHANGES,
        moved: ['docs/a.txt -> papers/a.txt', 'docs/sub/b.txt -> papers/sub/b.txt'],
      });
    });

    it('F-002/AC-42 動かなかった写しが在っても、消えたのと現れたのが 1 件ずつなら移動とみなす', async () => {
      put('a.txt', 'same');
      put('copy.txt', 'same');
      const catalog = open();
      await catalog.scan();

      rename('a.txt', 'moved.txt');
      const report = await catalog.scan();

      expect(changesOf(report)).toEqual({ ...NO_CHANGES, moved: ['a.txt -> moved.txt'] });
      expect(pathsOf(catalog.files())).toEqual(['copy.txt', 'moved.txt']);
    });

    it('F-002/AC-3 fileKeys を渡すと、識別子が新しいパスへ引き継がれ、元のパスからは外れる', async () => {
      put('a.txt', 'moving');
      const fileKeys = openFileKeys(ledger);
      const catalog = open({ fileKeys });
      await catalog.scan();
      const key = fileKeys.assign('a.txt');

      rename('a.txt', 'docs/a.txt');
      await catalog.scan();

      expect(fileKeys.find('docs/a.txt')).toBe(key);
      expect(fileKeys.find('a.txt')).toBeUndefined();
    });

    it.each([
      ['消えたのが 1 件、現れたのが 2 件', ['a.txt'], ['x.txt', 'y.txt']],
      ['消えたのが 2 件、現れたのが 1 件', ['a.txt', 'b.txt'], ['x.txt']],
      ['消えたのが 2 件、現れたのが 2 件', ['a.txt', 'b.txt'], ['x.txt', 'y.txt']],
    ] as ReadonlyArray<readonly [string, readonly string[], readonly string[]]>)(
      'F-002/AC-42 同じ内容で%sなら、移動とみなさず added と removed に入る',
      async (_label, gone, appeared) => {
        for (const relativePath of gone) put(relativePath, 'same');
        const catalog = open();
        await catalog.scan();

        for (const relativePath of gone) remove(relativePath);
        for (const relativePath of appeared) put(relativePath, 'same');
        const report = await catalog.scan();

        expect(changesOf(report)).toEqual({ ...NO_CHANGES, added: appeared, removed: gone });
        expect(pathsOf(catalog.files())).toEqual(appeared);
      },
    );
  });

  describe('[6] Filetto の中での移動', () => {
    it('F-002/AC-42 openFileMover で動かした後の走査でも、識別子は新しいパスにだけ在り、値が保たれる', async () => {
      put('a.txt', 'moving');
      const fileKeys = openFileKeys(ledger);
      const catalog = open({ fileKeys });
      await catalog.scan();
      const key = fileKeys.assign('a.txt');
      const mover = openFileMover({ source, history: openHistory({ ledger, clock: () => new Date(now) }), fileKeys });
      await mover.move('a.txt', 'docs/b.txt', { via: 'rest' });

      const report = await catalog.scan();

      expect(changesOf(report)).toEqual({ ...NO_CHANGES, moved: ['a.txt -> docs/b.txt'] });
      expect(fileKeys.find('docs/b.txt')).toBe(key);
      expect(fileKeys.find('a.txt')).toBeUndefined();
    });
  });

  describe('[7] 更新されて間もないファイル', () => {
    it('F-002/AC-42 既定では更新から 2000 ミリ秒以内の新しいファイルを読まずに deferred へ入れ、時計を進めた次の走査で added に入れる', async () => {
      put('fresh.txt', 'fresh', START - 2 * SECOND_MS);
      put('settled.txt', 'settled', START - 3 * SECOND_MS);
      const catalog = open();

      const first = await catalog.scan();
      expect(changesOf(first)).toEqual({ ...NO_CHANGES, added: ['settled.txt'], deferred: ['fresh.txt'] });
      expect(reads).not.toContain('fresh.txt');
      expect(pathsOf(catalog.files())).toEqual(['settled.txt']);

      now += 10 * SECOND_MS;
      const second = await catalog.scan();
      expect(changesOf(second)).toEqual({ ...NO_CHANGES, added: ['fresh.txt'] });
      expect(pathsOf(catalog.files())).toEqual(['fresh.txt', 'settled.txt']);
    });

    it('F-002/AC-42 settleMs を渡すと、その時間で判断する', async () => {
      put('fresh.txt', 'fresh', START - 9 * SECOND_MS);
      put('settled.txt', 'settled', START - 11 * SECOND_MS);

      const report = await open({ settleMs: 10 * SECOND_MS }).scan();

      expect(changesOf(report)).toEqual({ ...NO_CHANGES, added: ['settled.txt'], deferred: ['fresh.txt'] });
    });

    it('F-002/AC-42 知っているファイルが書き換えられて間もない間は前の内容のまま残り、時計を進めた次の走査で updated に入る', async () => {
      put('a.txt', 'before');
      const catalog = open();
      await catalog.scan();
      const before = catalog.files();
      reads = [];

      put('a.txt', 'after the change', START - SECOND_MS);
      const first = await catalog.scan();
      expect(changesOf(first)).toEqual({ ...NO_CHANGES, deferred: ['a.txt'] });
      expect(reads).toEqual([]);
      expect(catalog.files()).toEqual(before);

      now += 10 * SECOND_MS;
      const second = await catalog.scan();
      expect(changesOf(second)).toEqual({ ...NO_CHANGES, updated: ['a.txt'] });
      expect(catalog.files()[0]?.contentHash).toBe(sha256('after the change'));
    });

    it('F-002/AC-42 更新時刻が未来のファイルは、その時刻が来る前に読む', async () => {
      put('future.txt', 'future', START + 24 * HOUR_MS);
      const catalog = open();

      // Whether the very first scan already reads it is not promised; that it does not wait for the clock is
      await catalog.scan();
      now += 10 * SECOND_MS;
      await catalog.scan();

      expect(catalog.files()).toMatchObject([{ path: 'future.txt', contentHash: sha256('future') }]);
      expect(catalog.isPending('future.txt')).toBe(true);
    });
  });

  describe('[8] 読めないファイル', () => {
    it.each([
      ['openRead が失敗する', () => Promise.reject(new Error('EBUSY: locked'))],
      [
        '読んでいる途中で失敗する',
        () =>
          Promise.resolve(
            Readable.from(
              (async function* () {
                yield Buffer.from('par');
                throw new Error('EIO: read error');
              })(),
            ),
          ),
      ],
    ] as ReadonlyArray<readonly [string, () => Promise<Readable>]>)(
      'F-002/AC-42 %sファイルは failed に入り、ほかのファイルの走査は続き、次の走査で読めれば added に入る',
      async (_label, broken) => {
        put('a.txt', 'a');
        put('locked.txt', 'locked');
        put('z.txt', 'z');
        intercept = (relativePath) => (relativePath === 'locked.txt' ? broken() : undefined);
        const catalog = open();

        const first = await catalog.scan();
        expect(changesOf(first)).toEqual({ ...NO_CHANGES, added: ['a.txt', 'z.txt'], failed: ['locked.txt'] });
        expect(first.failed[0]?.message).toMatch(/\S/);
        expect(pathsOf(catalog.files())).toEqual(['a.txt', 'z.txt']);

        intercept = () => undefined;
        const second = await catalog.scan();
        expect(changesOf(second)).toEqual({ ...NO_CHANGES, added: ['locked.txt'] });
        expect(catalog.filesOf(sha256('locked'))).toHaveLength(1);
      },
    );

    it.each([
      ['大きさ', 'a longer content', OLD],
      ['更新時刻', 'AFTER!', NEWER],
    ] as const)(
      'F-002/AC-42 読んでいる間に%sが変わったファイルは deferred に入り、次の走査で新しい内容が added に入る',
      async (_label, changed, modifiedAt) => {
        put('a.txt', 'before');
        intercept = (relativePath) =>
          relativePath === 'a.txt'
            ? Promise.resolve(
                Readable.from(
                  (async function* () {
                    yield Buffer.from('before');
                    // Runs after the content was handed out and before the stream ends
                    put('a.txt', changed, modifiedAt);
                  })(),
                ),
              )
            : undefined;
        const catalog = open();

        const first = await catalog.scan();
        expect(changesOf(first)).toEqual({ ...NO_CHANGES, deferred: ['a.txt'] });
        expect(catalog.files()).toEqual([]);

        intercept = () => undefined;
        const second = await catalog.scan();
        expect(changesOf(second)).toEqual({ ...NO_CHANGES, added: ['a.txt'] });
        expect(catalog.files()[0]?.contentHash).toBe(sha256(changed));
      },
    );
  });

  describe('[9] 処理待ちの列', () => {
    it('F-002/AC-22 next() は列へ入った順(同じ走査の中では path の昇順)で返し、complete するまで同じものを返す', async () => {
      put('m.txt', 'm');
      put('k/n.txt', 'n');
      const catalog = open();
      await catalog.scan();
      put('a.txt', 'a');
      await catalog.scan();

      const first = catalog.next();
      expect(first).toEqual({ contentHash: sha256('n'), file: catalog.filesOf(sha256('n'))[0] });
      expect(catalog.next()).toEqual(first);
      expect(catalog.pendingCount()).toBe(3);

      expect(drain(catalog)).toEqual([sha256('n'), sha256('m'), sha256('a')]);
      expect(catalog.next()).toBeUndefined();
      expect(catalog.pendingCount()).toBe(0);
    });

    it('F-002/AC-22 同じ内容のファイルが 2 件在っても列には 1 件で、pendingCount() はファイルの数', async () => {
      put('a.txt', 'same');
      put('b.txt', 'other');
      put('z.txt', 'same');
      const catalog = open();
      await catalog.scan();

      expect(catalog.pendingCount()).toBe(3);
      expect(['a.txt', 'b.txt', 'z.txt'].map((each) => catalog.isPending(each))).toEqual([true, true, true]);
      expect(catalog.next()?.contentHash).toBe(sha256('same'));

      catalog.complete(sha256('same'));

      expect(catalog.pendingCount()).toBe(1);
      expect(['a.txt', 'b.txt', 'z.txt'].map((each) => catalog.isPending(each))).toEqual([false, true, false]);
      expect(drain(catalog)).toEqual([sha256('other')]);
    });

    it.each<[string, (catalog: Catalog) => void]>([
      ['take', (catalog) => void ['d/a.txt', 'd/b.txt'].forEach((each) => catalog.take(each))],
      ['takeUnder', (catalog) => void catalog.takeUnder('d')],
    ])('F-007/AC-2 先頭のファイルを %s で外すと、next() は後ろの処理待ちを返し、全部外すと undefined になる。pendingCount() と食い違わない', async (_label, takeHead) => {
      for (const each of ['d/a.txt', 'd/b.txt', 'e.txt', 'f.txt']) put(each, each);
      const catalog = open();
      await catalog.scan();
      expect(catalog.next()?.file.path).toBe('d/a.txt');

      takeHead(catalog);

      expect(catalog.pendingCount()).toBe(2);
      expect(catalog.next()?.file.path).toBe('e.txt');

      catalog.take('e.txt');
      expect(catalog.pendingCount()).toBe(1);
      expect(catalog.next()?.file.path).toBe('f.txt');

      catalog.take('f.txt');
      expect(catalog.pendingCount()).toBe(0);
      expect(catalog.next()).toBeUndefined();
    });
  });

  describe('[10] 再開', () => {
    it('F-002/AC-45 開き直すと、残りだけが元の順番で出てくる。走査しても処理済みは戻らない', async () => {
      put('b.txt', 'b');
      put('c.txt', 'c');
      const before = open();
      await before.scan();
      put('a.txt', 'a');
      await before.scan();
      before.complete(sha256('b'));

      const catalog = reopen();

      expect(pathsOf(catalog.files())).toEqual(['a.txt', 'b.txt', 'c.txt']);
      expect(catalog.pendingCount()).toBe(2);
      expect(catalog.next()?.contentHash).toBe(sha256('c'));
      expect(changesOf(await catalog.scan())).toEqual(NO_CHANGES);
      expect(catalog.isPending('b.txt')).toBe(false);
      expect(drain(catalog)).toEqual([sha256('c'), sha256('a')]);
    });

    it('F-002/AC-45 処理済みの内容の写しが足されても、処理待ちにならない(開き直した後も)', async () => {
      put('a.txt', 'same');
      const before = open();
      await before.scan();
      drain(before);

      put('copy-1.txt', 'same');
      expect(changesOf(await before.scan())).toEqual({ ...NO_CHANGES, added: ['copy-1.txt'] });
      expect(before.next()).toBeUndefined();

      const catalog = reopen();
      put('copy-2.txt', 'same');
      expect(changesOf(await catalog.scan())).toEqual({ ...NO_CHANGES, added: ['copy-2.txt'] });
      expect(catalog.isPending('copy-2.txt')).toBe(false);
      expect(catalog.pendingCount()).toBe(0);
      expect(catalog.next()).toBeUndefined();
    });
  });

  describe('[11] 無くなった内容がもう一度現れる', () => {
    it('F-002/AC-45 処理済みの内容を持つファイルがすべて消えた後で、同じ内容が現れると処理待ちになる', async () => {
      put('a.txt', 'content');
      const catalog = open();
      await catalog.scan();
      drain(catalog);
      remove('a.txt');
      await catalog.scan();
      expect(catalog.next()).toBeUndefined();

      put('b.txt', 'content');
      await catalog.scan();

      expect(catalog.isPending('b.txt')).toBe(true);
      expect(drain(catalog)).toEqual([sha256('content')]);
    });

    it('F-002/AC-45 書き換えで無くなった処理済みの内容へ戻すと、処理待ちになる', async () => {
      put('a.txt', 'first');
      const catalog = open();
      await catalog.scan();
      drain(catalog);
      put('a.txt', 'second version', NEWER);
      await catalog.scan();
      drain(catalog);

      put('a.txt', 'first', NEWER + HOUR_MS);
      await catalog.scan();

      expect(catalog.isPending('a.txt')).toBe(true);
      expect(drain(catalog)).toEqual([sha256('first')]);
    });
  });

  describe('[12] 同時の走査', () => {
    it('F-002/AC-42 scan() を同時に 2 回呼ぶと、走査は 1 回だけ行われ、同じ報告が返る', async () => {
      put('a.txt', 'a');
      put('b.txt', 'b');
      const catalog = open();

      const [first, second] = await Promise.all([catalog.scan(), catalog.scan()]);

      expect(changesOf(first)).toEqual({ ...NO_CHANGES, added: ['a.txt', 'b.txt'] });
      expect(second).toEqual(first);
      expect(sorted(reads)).toEqual(['a.txt', 'b.txt']);

      // Once it is over, the next call scans again
      put('c.txt', 'c');
      expect(changesOf(await catalog.scan())).toEqual({ ...NO_CHANGES, added: ['c.txt'] });
    });
  });

  describe('[13] 原本を変えない', () => {
    it('F-002/AC-42 走査の前後で、原本のフォルダの中身と更新時刻が同じ', async () => {
      function snapshot(): string[] {
        const names = fs.readdirSync(sourceDir, { recursive: true, encoding: 'utf8' }).sort();
        return ['', ...names].map((name) => {
          const target = path.join(sourceDir, name);
          const stats = fs.statSync(target);
          return `${name} ${stats.mtimeMs} ${stats.isFile() ? sha256(fs.readFileSync(target)) : 'dir'}`;
        });
      }
      put('a.txt', 'a');
      put('docs/sub/b.txt', 'b');
      put('fresh.txt', 'fresh', START);
      fs.mkdirSync(absolute('empty-folder'));
      const before = snapshot();
      const catalog = open();

      await catalog.scan();
      now += HOUR_MS;
      await catalog.scan();

      expect(snapshot()).toEqual(before);
      expect(catalog.files()).toHaveLength(3);
    });
  });
});
