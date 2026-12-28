import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openFileKeys } from '../../src/files/index.js';
import type { FileKeys } from '../../src/files/index.js';
import { openCatalog, openVersionKeeper } from '../../src/ingest/index.js';
import type { Catalog, VersionKeeper, VersionKeeperReport } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';
import { VersionStoreError, openVersionStore } from '../../src/version/index.js';
import type { VersionRecord, VersionStore } from '../../src/version/index.js';

const START = Date.parse('2026-03-01T12:00:00.000Z');
/** Modification times start here and advance with every write, long before the scan */
const OLD = START - 5 * 60 * 60 * 1000;

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function failedPaths(report: VersionKeeperReport): string[] {
  return report.failed.map((failure) => failure.path).sort();
}

interface Save {
  readonly fileKey: string;
  readonly content: Buffer;
}

/** In-memory VersionStore. It appends on every save, so a save that was not needed shows up as a version. */
class MemoryVersionStore implements VersionStore {
  /** Every call to save, including the failed ones */
  readonly saves: Save[] = [];
  /** Runs before a save is stored; throw to make the save fail */
  beforeSave: (save: Save) => void | Promise<void> = () => undefined;
  beforeList: (fileKey: string) => void = () => undefined;
  private readonly versions = new Map<string, { record: VersionRecord; content: Buffer }[]>();

  async save(fileKey: string, content: Uint8Array): Promise<VersionRecord> {
    const save = { fileKey, content: Buffer.from(content) };
    this.saves.push(save);
    await this.beforeSave(save);
    const stored = this.versions.get(fileKey) ?? [];
    const record: VersionRecord = {
      versionId: `v${stored.length + 1}`,
      fileKey,
      contentHash: sha256(save.content),
      size: save.content.byteLength,
      savedAt: new Date(START).toISOString(),
    };
    this.versions.set(fileKey, [...stored, { record, content: save.content }]);
    return record;
  }

  async list(fileKey: string): Promise<readonly VersionRecord[]> {
    this.beforeList(fileKey);
    return (this.versions.get(fileKey) ?? []).map((version) => version.record);
  }

  async read(fileKey: string, versionId: string): Promise<Uint8Array> {
    const found = this.versions.get(fileKey)?.find((version) => version.record.versionId === versionId);
    if (found === undefined) throw new VersionStoreError('not-found', 'no such version');
    return found.content;
  }

  /** Stored contents of one file as text, oldest first */
  texts(fileKey: string | undefined): string[] {
    return (this.versions.get(fileKey ?? '') ?? []).map((version) => version.content.toString('utf8'));
  }

  deleteAll(): Promise<number> {
    throw new Error('not expected in these tests');
  }

  verify(): Promise<never> {
    throw new Error('not expected in these tests');
  }

  verificationLog(): Promise<never> {
    throw new Error('not expected in these tests');
  }

  async close(): Promise<void> {}
}

describe('走査で見つけた内容の保管(openVersionKeeper)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledger: Ledger;
  let source: SourceRoot;
  let fileKeys: FileKeys;
  let catalog: Catalog;
  let versions: MemoryVersionStore;
  let modifiedAt: number;
  /** Paths passed to openRead, in order */
  let reads: string[];
  /** Replaces the reading of one path; undefined falls back to the real file */
  let intercept: (relativePath: string) => Promise<Readable> | undefined;

  function absolute(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  /** Every write gets its own modification time, so the next scan always notices it. */
  function put(relativePath: string, content: string | Uint8Array): void {
    const target = absolute(relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    modifiedAt += 60_000;
    fs.utimesSync(target, new Date(modifiedAt), new Date(modifiedAt));
  }

  function remove(relativePath: string): void {
    fs.rmSync(absolute(relativePath));
  }

  function rename(from: string, to: string): void {
    fs.mkdirSync(path.dirname(absolute(to)), { recursive: true });
    fs.renameSync(absolute(from), absolute(to));
  }

  function openKeeper(store: VersionStore = versions): VersionKeeper {
    return openVersionKeeper({ catalog, source, fileKeys, versions: store });
  }

  async function scanAndRun(keeper: VersionKeeper): Promise<VersionKeeperReport> {
    await catalog.scan();
    return keeper.run();
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-keeper-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(sourceDir);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });
    modifiedAt = OLD;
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
    fileKeys = openFileKeys(ledger);
    catalog = openCatalog({ source, ledger, fileKeys, clock: () => new Date(START) });
    versions = new MemoryVersionStore();
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[1] 見つけた内容の保管', () => {
    it('F-002/AC-43 どの拡張子のファイルも、空のファイルも、原本と同じバイト列で 1 つずつ保管する', async () => {
      const contents: Record<string, Uint8Array> = {
        'readme.txt': Buffer.from('hello\n'),
        'docs/sub/report.pdf': Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x0d, 0x0a]),
        'docs/empty.txt': Buffer.alloc(0),
        'photos/🎉.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        'archive.unknown': Buffer.from('unknown extension'),
        'no-extension': Buffer.from('no extension'),
        // Larger than one chunk of a read stream
        'large.bin': Buffer.alloc(300_000, 'filetto-0123456789'),
        '資料/報告書.docx': Buffer.from('日本語の内容'),
      };
      for (const [relativePath, content] of Object.entries(contents)) put(relativePath, content);

      const report = await scanAndRun(openKeeper());

      expect(report).toEqual({ saved: Object.keys(contents).sort(), failed: [] });
      expect(versions.saves).toHaveLength(Object.keys(contents).length);
      for (const [relativePath, content] of Object.entries(contents)) {
        const key = fileKeys.find(relativePath);
        expect(key, relativePath).toBeDefined();
        const saves = versions.saves.filter((save) => save.fileKey === key);
        expect(saves, relativePath).toHaveLength(1);
        expect(saves[0]?.content.equals(content), relativePath).toBe(true);
      }
    });

    it('F-002/AC-43 識別子が既に在るパスは、その識別子で保管する', async () => {
      put('a.txt', 'a');
      const key = fileKeys.assign('a.txt');

      await scanAndRun(openKeeper());

      expect(fileKeys.find('a.txt')).toBe(key);
      expect(versions.saves.map((save) => save.fileKey)).toEqual([key]);
    });

    it('F-002/AC-43 saved は、フォルダごとではなく path の全体の昇順で並ぶ', async () => {
      for (const relativePath of ['a/b.txt', 'b.txt', 'a.txt', 'a-1.txt']) put(relativePath, relativePath);

      const report = await scanAndRun(openKeeper());

      expect(report.saved).toEqual(['a-1.txt', 'a.txt', 'a/b.txt', 'b.txt']);
    });

    it('F-002/AC-43 一覧が空なら、何も保管しない', async () => {
      expect(await scanAndRun(openKeeper())).toEqual({ saved: [], failed: [] });
      expect(versions.saves).toEqual([]);
    });
  });

  describe('[2] 変わらない内容', () => {
    it('F-002/AC-43 2 回目の run は、保管せず、原本も読まない', async () => {
      put('a.txt', 'a');
      put('empty.txt', '');
      const keeper = openKeeper();
      await scanAndRun(keeper);
      expect(versions.saves).toHaveLength(2);
      reads = [];

      const report = await keeper.run();

      expect(report).toEqual({ saved: [], failed: [] });
      expect(versions.saves).toHaveLength(2);
      expect(reads).toEqual([]);
    });

    it('F-002/AC-43 作り直した keeper でも、最後のバージョンと同じ内容は保管しない', async () => {
      put('a.txt', 'a');
      put('b.txt', 'b');
      await scanAndRun(openKeeper());
      put('b.txt', 'b2');

      const report = await scanAndRun(openKeeper());

      expect(report).toEqual({ saved: ['b.txt'], failed: [] });
      expect(versions.texts(fileKeys.find('a.txt'))).toEqual(['a']);
      expect(versions.texts(fileKeys.find('b.txt'))).toEqual(['b', 'b2']);
    });
  });

  describe('[3][4] 上書き', () => {
    it('F-002/AC-43 上書きの後の run で新しい内容が 2 つ目になり、前の内容も取り出せる(本物の保管領域)', async () => {
      const store = await openVersionStore({ storagePath: path.join(tempRoot, 'store') });
      try {
        put('a.txt', 'before');
        const keeper = openKeeper(store);
        expect(await scanAndRun(keeper)).toEqual({ saved: ['a.txt'], failed: [] });

        put('a.txt', 'after the overwrite');
        expect(await scanAndRun(keeper)).toEqual({ saved: ['a.txt'], failed: [] });

        const key = fileKeys.find('a.txt') ?? '';
        const contents: string[] = [];
        for (const version of await store.list(key)) {
          contents.push(Buffer.from(await store.read(key, version.versionId)).toString('utf8'));
        }
        expect(contents).toEqual(['before', 'after the overwrite']);
      } finally {
        await store.close();
      }
    });

    it('F-002/AC-43 上書きしたファイルだけを保管し、ほかのファイルは保管しない', async () => {
      put('a.txt', 'before');
      put('b.txt', 'other');
      const keeper = openKeeper();
      await scanAndRun(keeper);

      put('a.txt', 'after');
      const report = await scanAndRun(keeper);

      expect(report).toEqual({ saved: ['a.txt'], failed: [] });
      expect(versions.texts(fileKeys.find('a.txt'))).toEqual(['before', 'after']);
      expect(versions.texts(fileKeys.find('b.txt'))).toEqual(['other']);
    });

    it.each([
      ['同じ keeper', false],
      ['作り直した keeper', true],
    ] as const)('F-002/AC-43 前の内容へ戻した(A → B → A)ときも、3 つ目として保管する(%s)', async (_label, recreate) => {
      let keeper = openKeeper();
      for (const content of ['A', 'B', 'A']) {
        put('a.txt', content);
        if (recreate) keeper = openKeeper();
        expect(await scanAndRun(keeper)).toEqual({ saved: ['a.txt'], failed: [] });
      }

      expect(versions.texts(fileKeys.find('a.txt'))).toEqual(['A', 'B', 'A']);
    });
  });

  describe('[5] 走査の後の書き換え', () => {
    it.each([
      ['大きさも違う', 'rewritten after the scan'],
      ['大きさは同じ', 'SECOND'],
    ] as const)('F-002/AC-43 一覧と違う内容は保管せず failed に入れ、次の走査の後に保管する(%s)', async (_label, rewritten) => {
      put('a.txt', 'first!');
      put('b.txt', 'other');
      const keeper = openKeeper();
      await catalog.scan();
      put('a.txt', rewritten);

      const report = await keeper.run();

      expect(report.saved).toEqual(['b.txt']);
      expect(failedPaths(report)).toEqual(['a.txt']);
      expect(report.failed[0]?.message).not.toBe('');
      expect(versions.saves.map((save) => save.content.toString('utf8'))).toEqual(['other']);

      expect(await scanAndRun(keeper)).toEqual({ saved: ['a.txt'], failed: [] });
      expect(versions.texts(fileKeys.find('a.txt'))).toEqual([rewritten]);
    });
  });

  describe('[6] 保管の失敗', () => {
    it.each([
      ['VersionStoreError(unavailable)', () => new VersionStoreError('unavailable', 'the store is not available')],
      ['VersionStoreError(failed)', () => new VersionStoreError('failed', 'the store failed')],
      ['ほかの例外', () => new TypeError('unexpected')],
      ['message が空の例外', () => new Error('')],
    ] as const)('F-002/AC-44 1 つの保管が失敗しても続け、次の run でやり直す: %s', async (_label, createError) => {
      for (const name of ['a.txt', 'b.txt', 'c.txt']) put(name, name);
      const keeper = openKeeper();
      versions.beforeSave = (save) => {
        if (save.content.toString('utf8') === 'b.txt') throw createError();
      };

      const report = await scanAndRun(keeper);

      expect(report.saved).toEqual(['a.txt', 'c.txt']);
      expect(failedPaths(report)).toEqual(['b.txt']);
      expect(report.failed[0]?.message).toEqual(expect.stringMatching(/\S/));

      versions.beforeSave = () => undefined;
      expect(await keeper.run()).toEqual({ saved: ['b.txt'], failed: [] });
      for (const name of ['a.txt', 'b.txt', 'c.txt']) expect(versions.texts(fileKeys.find(name))).toEqual([name]);
    });

    it('F-002/AC-44 全部の保管が失敗しても例外を投げず、全部が failed に入る', async () => {
      put('a.txt', 'a');
      put('b.txt', 'b');
      versions.beforeSave = () => {
        throw new VersionStoreError('unavailable', 'the store is not available');
      };

      const report = await scanAndRun(openKeeper());

      expect(report.saved).toEqual([]);
      expect(failedPaths(report)).toEqual(['a.txt', 'b.txt']);
    });

    it('F-002/AC-44 保管済みのバージョンの一覧を読めないファイルも failed に入り、ほかは続ける', async () => {
      put('a.txt', 'a');
      put('b.txt', 'b');
      const broken = fileKeys.assign('a.txt');
      const keeper = openKeeper();
      versions.beforeList = (fileKey) => {
        if (fileKey === broken) throw new VersionStoreError('unavailable', 'the store is not available');
      };

      const report = await scanAndRun(keeper);

      expect(report.saved).toEqual(['b.txt']);
      expect(failedPaths(report)).toEqual(['a.txt']);

      versions.beforeList = () => undefined;
      expect(await keeper.run()).toEqual({ saved: ['a.txt'], failed: [] });
    });

    it('F-002/AC-44 走査の後に消えたファイルは failed に入り、ほかは続ける', async () => {
      put('a.txt', 'a');
      put('b.txt', 'b');
      const keeper = openKeeper();
      await catalog.scan();
      remove('a.txt');

      const report = await keeper.run();

      expect(report.saved).toEqual(['b.txt']);
      expect(failedPaths(report)).toEqual(['a.txt']);
      expect(report.failed[0]?.message).toEqual(expect.stringMatching(/\S/));
    });

    it('F-002/AC-44 読み取りの途中の失敗も failed に入り、途中までの内容を保管せず、次の run でやり直す', async () => {
      put('a.txt', 'complete content');
      put('b.txt', 'b');
      const keeper = openKeeper();
      await catalog.scan();
      intercept = (relativePath) =>
        relativePath === 'a.txt'
          ? Promise.resolve(
              Readable.from(
                (async function* () {
                  yield Buffer.from('complete');
                  throw new Error('read error');
                })(),
              ),
            )
          : undefined;

      const report = await keeper.run();

      expect(report.saved).toEqual(['b.txt']);
      expect(failedPaths(report)).toEqual(['a.txt']);
      expect(versions.saves).toHaveLength(1);

      intercept = () => undefined;
      expect(await keeper.run()).toEqual({ saved: ['a.txt'], failed: [] });
      expect(versions.texts(fileKeys.find('a.txt'))).toEqual(['complete content']);
    });
  });

  describe('[7][8] 移動・同じ内容・置き直し', () => {
    it.each([
      ['同じ keeper', false],
      ['作り直した keeper', true],
    ] as const)('F-002/AC-43 移動したファイルは、内容が同じなら保管しない(%s)', async (_label, recreate) => {
      put('a.txt', 'content');
      const keeper = openKeeper();
      await scanAndRun(keeper);
      const key = fileKeys.find('a.txt');

      rename('a.txt', 'docs/moved.txt');
      const report = await scanAndRun(recreate ? openKeeper() : keeper);

      expect(fileKeys.find('docs/moved.txt')).toBe(key);
      expect(report).toEqual({ saved: [], failed: [] });
      expect(versions.saves).toHaveLength(1);
    });

    it('F-002/AC-43 移動の後に書き換えると、同じ識別子の続きのバージョンになる', async () => {
      put('a.txt', 'before');
      const keeper = openKeeper();
      await scanAndRun(keeper);
      const key = fileKeys.find('a.txt');
      rename('a.txt', 'b.txt');
      await scanAndRun(keeper);

      put('b.txt', 'after');
      expect(await scanAndRun(keeper)).toEqual({ saved: ['b.txt'], failed: [] });

      expect(versions.texts(key)).toEqual(['before', 'after']);
    });

    it('F-002/AC-43 同じ内容の別のファイルは、それぞれの識別子で保管する', async () => {
      put('a.txt', 'same');
      put('b.txt', 'same');

      const report = await scanAndRun(openKeeper());

      expect(report).toEqual({ saved: ['a.txt', 'b.txt'], failed: [] });
      expect(fileKeys.find('a.txt')).not.toBe(fileKeys.find('b.txt'));
      expect(versions.texts(fileKeys.find('a.txt'))).toEqual(['same']);
      expect(versions.texts(fileKeys.find('b.txt'))).toEqual(['same']);
    });

    it('F-002/AC-43 移動で空いたパスに置かれた同じ内容のファイルは、識別子が違うので保管する', async () => {
      put('a.txt', 'same');
      const keeper = openKeeper();
      await scanAndRun(keeper);
      rename('a.txt', 'moved.txt');
      await catalog.scan();
      put('a.txt', 'same');

      const report = await scanAndRun(keeper);

      expect(report).toEqual({ saved: ['a.txt'], failed: [] });
      expect(fileKeys.find('a.txt')).not.toBe(fileKeys.find('moved.txt'));
      expect(versions.texts(fileKeys.find('a.txt'))).toEqual(['same']);
      expect(versions.texts(fileKeys.find('moved.txt'))).toEqual(['same']);
    });

    it('F-002/AC-43 消えて同じパスにまた置かれたファイルは、内容が違えば続きのバージョンになる', async () => {
      put('a.txt', 'before');
      const keeper = openKeeper();
      await scanAndRun(keeper);
      const key = fileKeys.find('a.txt');
      remove('a.txt');
      expect(await scanAndRun(keeper)).toEqual({ saved: [], failed: [] });

      put('a.txt', 'placed again');
      expect(await scanAndRun(keeper)).toEqual({ saved: ['a.txt'], failed: [] });

      expect(fileKeys.find('a.txt')).toBe(key);
      expect(versions.texts(key)).toEqual(['before', 'placed again']);
    });
  });

  describe('[9] 同時の呼び出しと原本', () => {
    it('F-002/AC-43 同時に 2 回呼ぶと、2 回目は 1 回目の結果を待ち、保管は 1 回ずつになる', async () => {
      put('a.txt', 'a');
      put('b.txt', 'b');
      await catalog.scan();
      const keeper = openKeeper();
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = (): void => undefined;
      const saving = new Promise<void>((resolve) => {
        started = resolve;
      });
      versions.beforeSave = () => {
        started();
        return gate;
      };

      const first = keeper.run();
      const immediately = keeper.run();
      await saving;
      const whileSaving = keeper.run();
      release();

      const expected = { saved: ['a.txt', 'b.txt'], failed: [] };
      expect(await Promise.all([first, immediately, whileSaving])).toEqual([expected, expected, expected]);
      expect(versions.saves.map((save) => save.content.toString('utf8')).sort()).toEqual(['a', 'b']);
      // The shared result is not kept for later calls
      expect(await keeper.run()).toEqual({ saved: [], failed: [] });
    });

    it('F-002/AC-43 原本のフォルダを変えない(保管に失敗したときも)', async () => {
      put('a.txt', 'a');
      put('docs/b.bin', Buffer.from([0, 1, 2]));
      put('docs/fails.txt', 'fails');
      await catalog.scan();
      versions.beforeSave = (save) => {
        if (save.content.toString('utf8') === 'fails') throw new VersionStoreError('failed', 'the store failed');
      };
      const snapshot = (): unknown[] =>
        fs
          .readdirSync(sourceDir, { recursive: true, encoding: 'utf8' })
          .sort()
          .map((name) => {
            const target = path.join(sourceDir, name);
            const stats = fs.statSync(target);
            return [name, stats.mtimeMs, stats.isFile() ? sha256(fs.readFileSync(target)) : 'directory'];
          });
      const before = snapshot();

      const report = await openKeeper().run();

      expect(report.saved).toEqual(['a.txt', 'docs/b.bin']);
      expect(snapshot()).toEqual(before);
    });
  });
});
