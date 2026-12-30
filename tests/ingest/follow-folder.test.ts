import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MoveError, openFileKeys, openFileMover } from '../../src/files/index.js';
import type { FileKeys, FileMover } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import { followOperations, openCatalog } from '../../src/ingest/index.js';
import type { Catalog, CatalogFile } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';
import { openTrash, TrashError } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

const REST = { via: 'rest' } as const;
const START = Date.parse('2026-03-01T12:00:00.000Z');
/** Finished long before the scan */
const OLD = new Date(START - 60 * 60 * 1000);
const IN_DOCS = ['docs/a.txt', 'docs/sub/c.txt'];
const OTHERS = ['docs2/a.txt', 'plain.txt'];

describe('フォルダーの操作を、走査を待たずに取り込みの一覧へ反映する', () => {
  let tempRoot: string;
  let ledger: Ledger;
  let source: SourceRoot;
  let fileKeys: FileKeys;
  let catalog: Catalog;
  let mover: FileMover;
  let trash: Trash;

  function put(relativePath: string): void {
    const target = path.join(tempRoot, 'source', ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `content of ${relativePath}\n`);
    fs.utimesSync(target, OLD, OLD);
  }

  const paths = (files: readonly CatalogFile[] = catalog.files()): string[] => files.map((file) => file.path).sort();
  const follow = (parts: { mover?: FileMover; trash?: Trash } = {}): { trash: Trash; mover: FileMover } => followOperations({ trash, mover, entries: () => catalog, ...parts });

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-follow-folder-')));
    for (const file of [...IN_DOCS, ...OTHERS]) put(file);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });
    source = await openSourceRoot(path.join(tempRoot, 'source'));
    fileKeys = openFileKeys(ledger);
    for (const file of [...IN_DOCS, ...OTHERS]) fileKeys.assign(file);
    const history = openHistory({ ledger });
    mover = openFileMover({ source, history, fileKeys });
    trash = await openTrash({ source, trashPath: path.join(tempRoot, 'trash'), ledger, fileKeys, history });
    catalog = openCatalog({ source, ledger, fileKeys, clock: () => new Date(START) });
    await catalog.scan();
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('Catalog.takeUnder', () => {
    it('(F-006 基準 7・8) フォルダーの中の全部のファイルを一覧から外して返す。名前の頭が同じ隣は残す', () => {
      const before = catalog.files().filter((file) => IN_DOCS.includes(file.path));

      const taken = catalog.takeUnder('.\\docs');

      expect([...taken].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual(before);
      expect(paths()).toEqual(OTHERS);
      expect(catalog.takeUnder('docs')).toEqual([]);
    });

    it('(F-006 基準 7・8) 走査の間に外したら、その走査は、先に読んだファイルを一覧へ戻さない(一覧にまだ無かったファイルも)', async () => {
      put('docs/new.txt');
      put('docs2/new.txt');
      let taken = false;
      const slow: SourceRoot = {
        ...source,
        async openRead(target) {
          // Both new files are read after the scan has listed the folders
          if (!taken) {
            taken = true;
            catalog.takeUnder('docs');
          }
          return await source.openRead(target);
        },
      };
      const scanning = openCatalog({ source: slow, ledger, clock: () => new Date(START) });

      await scanning.scan();

      expect(taken).toBe(true);
      expect(paths()).toEqual([...OTHERS, 'docs2/new.txt'].sort());
    });
  });

  describe('moveFolder', () => {
    it('(F-006 基準 7) 成功したら、中のファイルを新しいパスで載せ直し、処理の状態を保つ。次の走査では何も変わらない', async () => {
      for (const file of catalog.files()) if (file.path !== 'docs/a.txt') catalog.complete(file.contentHash);
      const expected = catalog.files().map((file) => (IN_DOCS.includes(file.path) ? { ...file, path: `archive/${file.path}` } : file));
      const keys = IN_DOCS.map((file) => fileKeys.find(file));

      expect(await follow().mover.moveFolder('docs', 'archive\\docs', REST)).toEqual({ kind: 'move', from: 'docs', to: 'archive/docs' });

      const byPath = (files: readonly CatalogFile[]): CatalogFile[] => [...files].sort((a, b) => (a.path < b.path ? -1 : 1));
      expect(byPath(catalog.files())).toEqual(byPath(expected));
      expect(catalog.pendingPaths()).toEqual(['archive/docs/a.txt']);
      expect(await catalog.scan()).toMatchObject({ added: [], updated: [], removed: [], moved: [], deferred: [], failed: [] });
      expect(IN_DOCS.map((file) => fileKeys.find(`archive/${file}`))).toEqual(keys);
    });

    it('(F-006 基準 7) 動かしている間は一覧に無く、その間の走査が戻した前のパスも残さない', async () => {
      let during: string[] | undefined;
      const { mover: following } = follow({
        mover: {
          ...mover,
          async moveFolder(...input) {
            during = paths();
            // A scan that sees the folder where it was
            await catalog.scan();
            expect(paths()).toEqual([...IN_DOCS, ...OTHERS]);
            return await mover.moveFolder(...input);
          },
        },
      });

      await following.moveFolder('docs', 'docs-2', REST);

      expect(during).toEqual(OTHERS);
      expect(paths()).toEqual(['docs-2/a.txt', 'docs-2/sub/c.txt', ...OTHERS].sort());
    });

    it('(F-006 基準 12) 失敗したら、同じ誤りを投げ、一覧は前と同じ', async () => {
      const before = catalog.files();

      await expect(follow().mover.moveFolder('docs', 'docs2', REST)).rejects.toBeInstanceOf(MoveError);

      expect(catalog.files()).toEqual(before);
    });
  });

  describe('moveFolderToTrash', () => {
    it('(F-006 基準 8) 成功したら、中のファイルが一覧から外れる。操作の間の走査が戻したものも残さない', async () => {
      const { trash: following } = follow({
        trash: {
          ...trash,
          async moveFolderToTrash(...input) {
            expect(paths()).toEqual(OTHERS);
            await catalog.scan();
            return await trash.moveFolderToTrash(...input);
          },
        },
      });

      const item = await following.moveFolderToTrash('docs', REST);

      expect(item).toMatchObject({ originalPath: 'docs', kind: 'directory' });
      expect(paths()).toEqual(OTHERS);
    });

    it('(F-006 基準 12) 失敗したら、同じ誤りを投げ、一覧は前と同じ', async () => {
      const before = catalog.files();
      const failure = new TrashError('failed', 'for the test');
      const { trash: following } = follow({ trash: { ...trash, moveFolderToTrash: () => Promise.reject(failure) } });

      await expect(following.moveFolderToTrash('docs')).rejects.toBe(failure);

      expect(catalog.files()).toEqual(before);
    });
  });

  it('(F-006 基準 7・8) 取り込みを始めていなくても、操作はできる', async () => {
    const following = followOperations({ trash, mover, entries: () => undefined });

    await following.mover.moveFolder('docs', 'docs-2', REST);
    await following.trash.moveFolderToTrash('docs-2');

    expect(fs.readdirSync(source.rootPath).sort()).toEqual(['docs2', 'plain.txt']);
  });
});
