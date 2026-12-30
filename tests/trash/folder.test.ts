import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openFileKeys } from '../../src/files/index.js';
import type { FileKeys } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { OutsideRootError, openSourceRoot } from '../../src/storage/index.js';
import { openTrash, openTrashedContents, sweepExpired, TrashError } from '../../src/trash/index.js';
import type { SweepReport, Trash, TrashErrorCode } from '../../src/trash/index.js';
import type { VersionStore } from '../../src/version/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-01-02T03:04:05.678Z');
/** Every file has a stable ID, except for docs/no-key.txt */
const FILES = ['docs/a.txt', 'docs/no-key.txt', 'docs/sub/c.txt', 'docs/sub/deep/日本語.txt', 'docs2/a.txt', 'plain.txt'];
const KEYED = FILES.filter((file) => file !== 'docs/no-key.txt');
const IN_DOCS = FILES.filter((file) => file.startsWith('docs/'));

const contentOf = (file: string): string => `content of ${file}\n`;
const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const totalSize = (files: readonly string[]): number => files.reduce((total, file) => total + Buffer.byteLength(contentOf(file)), 0);

/** Everything below `root`: files with their hash, folders, and links (not followed). */
function snapshot(root: string): string[] {
  const lines: string[] = [];
  function walk(directory: string, prefix: string): void {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix + dirent.name;
      const absolute = path.join(directory, dirent.name);
      if (dirent.isSymbolicLink()) {
        lines.push(`link ${relative}`);
      } else if (dirent.isDirectory()) {
        lines.push(`dir  ${relative}`);
        walk(absolute, `${relative}/`);
      } else {
        lines.push(`file ${relative} ${sha256(fs.readFileSync(absolute))}`);
      }
    }
  }
  walk(root, '');
  return lines.sort();
}

/** The hashes of every file below `root`, sorted */
function hashesUnder(root: string): string[] {
  return snapshot(root)
    .filter((line) => line.startsWith('file '))
    .map((line) => line.slice(line.lastIndexOf(' ') + 1))
    .sort();
}

async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must fail, but it succeeded');
}

function expectTrashError(error: unknown, code: TrashErrorCode): TrashError {
  expect(error).toBeInstanceOf(TrashError);
  expect((error as TrashError).code).toBe(code);
  return error as TrashError;
}

describe('フォルダーの削除と復元(openTrash・moveFolderToTrash)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledger: Ledger;
  let history: History;
  let fileKeys: FileKeys;
  let trash: Trash;
  let now: number;
  /** path → stable ID, before the operation */
  let keys: Map<string, string>;

  const clock = (): Date => new Date(now);

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  function put(relativePath: string, content: string): void {
    fs.mkdirSync(path.dirname(sourceFile(relativePath)), { recursive: true });
    fs.writeFileSync(sourceFile(relativePath), content);
  }

  function openLedgerParts(): void {
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    history = openHistory({ ledger, clock });
    fileKeys = openFileKeys(ledger);
  }

  async function open(overrides: { history?: History } = {}): Promise<Trash> {
    return await openTrash({ source: await openSourceRoot(sourceDir), trashPath: trashDir, ledger, clock, fileKeys, history, ...overrides });
  }

  /** A trash whose operations cannot be recorded in the history */
  async function openUnrecordable(): Promise<Trash> {
    return await open({
      history: {
        ...history,
        record: () => {
          throw new Error('the ledger is not available');
        },
      },
    });
  }

  /** The whole table of the stable IDs. A row that is left behind shows up as well */
  function keyTable(): object[] {
    return ledger.all('SELECT path, file_key FROM file_keys ORDER BY path');
  }

  async function state(): Promise<object> {
    const disk = snapshot(tempRoot).filter((line) => !/^\w+ +ledger(\/| |$)/.test(line));
    return { disk, keys: keyTable(), items: await trash.list(), history: history.list() };
  }

  /** Runs the call, which must fail and change nothing. Returns what was thrown. */
  async function failsWithoutTrace(call: () => Promise<unknown>): Promise<unknown> {
    const before = await state();
    const error = await rejection(call);
    expect(await state()).toEqual(before);
    return error;
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-trash-folder-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.mkdirSync(path.join(tempRoot, 'outside'));
    for (const file of FILES) put(file, contentOf(file));
    fs.mkdirSync(sourceFile('docs/empty'));
    now = T0;
    openLedgerParts();
    keys = new Map(KEYED.map((file) => [file, fileKeys.assign(file)]));
    trash = await open();
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('削除', () => {
    it('(F-006 基準 8) 中の項目ごと 1 つの項目としてゴミ箱へ移し、size は中のファイルの合計。記録は 1 件', async () => {
      const others = snapshot(sourceDir).filter((line) => !/^\w+ +docs(\/| |$)/.test(line));

      const item = await trash.moveFolderToTrash('.\\docs', { via: 'mcp' });

      expect(item).toEqual({ id: expect.any(String), originalPath: 'docs', deletedAt: new Date(T0).toISOString(), size: totalSize(IN_DOCS), kind: 'directory' });
      expect(await trash.list()).toEqual([item]);
      expect(snapshot(sourceDir)).toEqual(others);
      expect(hashesUnder(trashDir)).toEqual(IN_DOCS.map((file) => sha256(contentOf(file))).sort());
      const records = history.list();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind: 'delete', pathBefore: 'docs', pathAfter: null, via: 'mcp' });
    });

    it('(F-006 基準 8) 中のファイルの識別子の対応だけを外す(名前の頭が同じ隣のフォルダーは変えない)', async () => {
      await trash.moveFolderToTrash('docs');

      expect(keyTable()).toEqual(['docs2/a.txt', 'plain.txt'].map((file) => ({ path: file, file_key: keys.get(file) })));
    });

    it('(F-006 基準 8) ファイルの項目には kind のキーが無い(削除・一覧・復元)', async () => {
      const item = await trash.moveToTrash('docs/a.txt');

      expect(item).not.toHaveProperty('kind');
      expect((await trash.list())[0]).not.toHaveProperty('kind');
      expect(await trash.restore(item.id)).not.toHaveProperty('kind');
    });

    it.each<[string, string, TrashErrorCode]>([
      ['無いパス', 'docs/no-such', 'not-found'],
      ['ファイル', 'docs/a.txt', 'not-a-directory'],
      ['フォルダーを指すリンク', 'link', 'not-a-directory'],
      ['原本ディレクトリそのもの', '', 'not-a-directory'],
    ])('(F-006 基準 8) %sは拒み、何も変えない', async (_label, target, code) => {
      fs.symlinkSync(sourceFile('docs2'), sourceFile('link'), 'junction');

      expectTrashError(await failsWithoutTrace(() => trash.moveFolderToTrash(target)), code);
    });

    it('(F-006 基準 11) 原本ディレクトリの外を指せば OutsideRootError で、何も変えない', async () => {
      for (const target of ['../outside', 'docs/../../outside', path.join(tempRoot, 'outside')]) {
        expect(await failsWithoutTrace(() => trash.moveFolderToTrash(target)), target).toBeInstanceOf(OutsideRootError);
      }
    });

    it('(F-006 基準 12) 履歴に記録できなければ failed で、ディスク・識別子の対応・一覧が元へ戻る', async () => {
      const failing = await openUnrecordable();

      expectTrashError(await failsWithoutTrace(() => failing.moveFolderToTrash('docs')), 'failed');
    });
  });

  describe('復元', () => {
    it('(F-006 基準 8) 中の項目と識別子の対応ごと元のパスへ戻し、記録は 1 件', async () => {
      const before = { disk: snapshot(sourceDir), keys: keyTable() };
      const item = await trash.moveFolderToTrash('docs');

      expect(await trash.restore(item.id, { via: 'mcp' })).toEqual(item);

      expect({ disk: snapshot(sourceDir), keys: keyTable() }).toEqual(before);
      expect(await trash.list()).toEqual([]);
      expect(hashesUnder(trashDir)).toEqual([]);
      const records = history.list();
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({ kind: 'restore', pathBefore: 'docs', pathAfter: 'docs', via: 'mcp' });
    });

    it('(F-006 基準 8) 台帳とゴミ箱を開き直した後でも、同じに復元できる', async () => {
      const before = { disk: snapshot(sourceDir), keys: keyTable() };
      const item = await trash.moveFolderToTrash('docs');
      ledger.close();
      openLedgerParts();
      trash = await open();

      expect(await trash.list()).toEqual([item]);
      await trash.restore(item.id);

      expect({ disk: snapshot(sourceDir), keys: keyTable() }).toEqual(before);
    });

    it('(F-006 基準 8) 空のフォルダーは size 0 の項目になり、復元できる', async () => {
      const item = await trash.moveFolderToTrash('docs/empty');
      expect(item).toMatchObject({ originalPath: 'docs/empty', size: 0, kind: 'directory' });
      expect(fs.existsSync(sourceFile('docs/empty'))).toBe(false);

      await trash.restore(item.id);

      expect(fs.readdirSync(sourceFile('docs/empty'))).toEqual([]);
    });

    it('(F-006 基準 8) 元の親フォルダーが無くなっていれば、作って戻す', async () => {
      const item = await trash.moveFolderToTrash('docs/sub');
      fs.rmSync(sourceFile('docs'), { recursive: true });

      await trash.restore(item.id);

      expect(fs.readFileSync(sourceFile('docs/sub/c.txt'), 'utf8')).toBe(contentOf('docs/sub/c.txt'));
      expect(fileKeys.find('docs/sub/c.txt')).toBe(keys.get('docs/sub/c.txt'));
    });

    it('(F-006 基準 8) 先に中のファイルを消していても、フォルダーとファイルのそれぞれを、自分の識別子で戻す', async () => {
      const before = { disk: snapshot(sourceDir), keys: keyTable() };
      const file = await trash.moveToTrash('docs/a.txt');
      const folder = await trash.moveFolderToTrash('docs');
      expect(folder.size).toBe(totalSize(IN_DOCS.filter((name) => name !== 'docs/a.txt')));

      await trash.restore(folder.id);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(fileKeys.find('docs/a.txt')).toBeUndefined();
      await trash.restore(file.id);

      expect({ disk: snapshot(sourceDir), keys: keyTable() }).toEqual(before);
    });

    it('(F-006 基準 8) 同じパスのフォルダーを 2 回消したら、選んだ方の内容と識別子が戻り、もう一方はゴミ箱に残る', async () => {
      const first = await trash.moveFolderToTrash('docs');
      put('docs/a.txt', 'the second one\n');
      const secondKey = fileKeys.assign('docs/a.txt');
      const second = await trash.moveFolderToTrash('docs');

      await trash.restore(second.id);
      expect(snapshot(sourceFile('docs'))).toEqual([`file a.txt ${sha256('the second one\n')}`]);
      expect(fileKeys.find('docs/a.txt')).toBe(secondKey);
      expect(fileKeys.find('docs/sub/c.txt')).toBeUndefined();
      expect(await trash.list()).toEqual([first]);

      await trash.moveFolderToTrash('docs');
      await trash.restore(first.id);
      expect(fileKeys.find('docs/a.txt')).toBe(keys.get('docs/a.txt'));
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(contentOf('docs/a.txt'));
    });

    it.each<[string, (target: string) => void]>([
      ['ファイル', (target) => fs.writeFileSync(target, 'new\n')],
      // rename() of POSIX replaces an empty folder without an error
      ['空のフォルダー', (target) => fs.mkdirSync(target)],
      ['中身の在るフォルダー', (target) => fs.cpSync(path.join(path.dirname(target), 'docs2'), target, { recursive: true })],
    ])('(F-006 基準 8・9) 復元先に%sが在れば conflict で、path は復元先のパス。何も変えない', async (_label, occupy) => {
      const item = await trash.moveFolderToTrash('docs');
      occupy(sourceFile('docs'));

      const error = await failsWithoutTrace(() => trash.restore(item.id));

      expect(expectTrashError(error, 'conflict').path).toBe('docs');
    });

    it('(F-006 基準 12) 履歴に記録できなければ failed で、ディスク・識別子の対応・一覧が元へ戻る。後でやり直せる', async () => {
      const item = await trash.moveFolderToTrash('docs/sub/deep');
      // The parents are gone too: the restoration makes them, and has to take them away again
      const parent = await trash.moveFolderToTrash('docs');
      const failing = await openUnrecordable();

      for (const { id } of [parent, item]) expectTrashError(await failsWithoutTrace(() => failing.restore(id)), 'failed');

      await trash.restore(parent.id);
      await trash.restore(item.id);
      expect(keyTable()).toEqual([...keys].map(([file, key]) => ({ path: file, file_key: key })).sort((a, b) => (a.path < b.path ? -1 : 1)));
      expect(snapshot(sourceFile('docs')).filter((line) => line.startsWith('file '))).toHaveLength(IN_DOCS.length);
    });
  });

  it('(F-006 基準 8) フォルダーを扱う前の版の台帳に在る項目も、ファイルの項目として一覧に出て、識別子ごと復元できる', async () => {
    ledger.close();
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'old.db') });
    // The steps as they were before F-006 Task-2
    ledger.migrate('trash', [
      `CREATE TABLE trash_items(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    original_path TEXT NOT NULL, deleted_at TEXT NOT NULL, size INTEGER NOT NULL)`,
      'ALTER TABLE trash_items ADD COLUMN file_key TEXT',
    ]);
    const row = { id: 'old-item', originalPath: 'old.txt', deletedAt: new Date(T0).toISOString(), size: 4 };
    ledger.run('INSERT INTO trash_items(id, original_path, deleted_at, size, file_key) VALUES(?, ?, ?, ?, ?)', row.id, row.originalPath, row.deletedAt, row.size, 'old-key');
    fs.writeFileSync(path.join(trashDir, row.id), 'old\n');
    history = openHistory({ ledger, clock });
    fileKeys = openFileKeys(ledger);
    trash = await open();

    expect(await trash.list()).toEqual([row]);
    await trash.restore(row.id);

    expect(fs.readFileSync(sourceFile('old.txt'), 'utf8')).toBe('old\n');
    expect(fileKeys.find('old.txt')).toBe('old-key');
  });

  describe('保持期間の経過(sweepExpired)', () => {
    const docsKeys = (): string[] => IN_DOCS.flatMap((file) => keys.get(file) ?? []).sort();

    /** Sweeps, with a store of versions that only knows deleteAll. Returns the keys it was called with, sorted */
    async function sweep(deleteAll: (fileKey: string) => Promise<number>): Promise<{ report: SweepReport; calls: string[] }> {
      const calls: string[] = [];
      const versions = {
        deleteAll: (fileKey: string) => {
          calls.push(fileKey);
          return deleteAll(fileKey);
        },
      } as unknown as VersionStore;
      const report = await sweepExpired({ trashPath: trashDir, ledger, versions, retention: { kind: 'days', days: 30 }, clock });
      return { report, calls: calls.sort() };
    }

    it('(F-006 基準 8) 期限を過ぎたら、中の全部の識別子のバージョンと実体と項目を消す。versions は合計', async () => {
      const item = await trash.moveFolderToTrash('docs');
      const source = snapshot(sourceDir);
      const counts = new Map(docsKeys().map((key, index) => [key, 10 ** index]));
      now = T0 + 30 * DAY_MS;

      const { report, calls } = await sweep(async (key) => counts.get(key) ?? 0);

      expect(calls).toEqual(docsKeys());
      expect(report.purged).toEqual([{ id: item.id, originalPath: 'docs', versions: 111 }]);
      expect(report.failed).toEqual([]);
      expect(await trash.list()).toEqual([]);
      expect(snapshot(trashDir)).toEqual([]);
      expect(snapshot(sourceDir)).toEqual(source);
    });

    it('(F-006 基準 8) 期限の前のフォルダーは、同じ巡回でほかの項目が消えても、そのまま残り、復元できる', async () => {
      const before = { docs: snapshot(sourceFile('docs')), keys: keyTable() };
      const old = await trash.moveFolderToTrash('docs2');
      now = T0 + 1;
      const fresh = await trash.moveFolderToTrash('docs');
      now = T0 + 30 * DAY_MS;

      const { report, calls } = await sweep(async () => 1);

      expect(calls).toEqual([keys.get('docs2/a.txt')]);
      expect(report.purged.map(({ id }) => id)).toEqual([old.id]);
      expect(await trash.list()).toEqual([fresh]);
      await trash.restore(fresh.id);
      expect(snapshot(sourceFile('docs'))).toEqual(before.docs);
      expect(keyTable()).toEqual(before.keys.filter((row) => (row as { path: string }).path !== 'docs2/a.txt'));
    });

    it('(F-006 基準 8) 復元したフォルダーと、空のフォルダーでは、バージョンを消さない', async () => {
      await trash.restore((await trash.moveFolderToTrash('docs')).id);
      const empty = await trash.moveFolderToTrash('docs/empty');
      now = T0 + 31 * DAY_MS;

      const { report, calls } = await sweep(async () => 1);

      expect(calls).toEqual([]);
      expect(report.purged).toEqual([{ id: empty.id, originalPath: 'docs/empty', versions: 0 }]);
      expect(snapshot(trashDir)).toEqual([]);
    });

    it('(F-006 基準 8) どれか 1 つの識別子のバージョンを消せなければ、実体と項目を全部残して failed に載せ、次の巡回で消す', async () => {
      const item = await trash.moveFolderToTrash('docs');
      const body = snapshot(trashDir);
      now = T0 + 31 * DAY_MS;

      for (const broken of docsKeys()) {
        const { report } = await sweep(async (key) => {
          if (key === broken) throw new Error('the storage is unavailable');
          return 1;
        });
        expect(report.purged).toEqual([]);
        expect(report.failed).toEqual([{ id: item.id, reason: expect.any(String) }]);
        expect(await trash.list()).toEqual([item]);
        expect(snapshot(trashDir)).toEqual(body);
      }

      const { report, calls } = await sweep(async () => 1);
      // The one that failed last still has its versions
      expect(calls).toContain(docsKeys().at(-1));
      expect(report.purged.map(({ id }) => id)).toEqual([item.id]);
      expect(await trash.list()).toEqual([]);
      expect(snapshot(trashDir)).toEqual([]);
    });
  });

  describe('ゴミ箱に在る内容(openTrashedContents)', () => {
    async function hashes(): Promise<string[] | undefined> {
      const found = await openTrashedContents({ trashPath: trashDir, ledger }).hashes();
      return found === undefined ? undefined : [...found].sort();
    }
    const hashesOf = (files: readonly string[]): string[] => files.map((file) => sha256(contentOf(file))).sort();

    it('(F-006 基準 8) フォルダーの中の全部のファイルの SHA-256 を、ファイルの項目のものと合わせて返す。復元したら除く', async () => {
      await trash.moveToTrash('plain.txt');
      expect(await hashes()).toEqual(hashesOf(['plain.txt']));
      const folder = await trash.moveFolderToTrash('docs');

      expect(await hashes()).toEqual(hashesOf(['plain.txt', ...IN_DOCS]));
      // The second time, the values may come from the ledger
      expect(await hashes()).toEqual(hashesOf(['plain.txt', ...IN_DOCS]));

      await trash.restore(folder.id);
      expect(await hashes()).toEqual(hashesOf(['plain.txt']));
    });

    it('(F-006 基準 8) 空のフォルダーだけなら、空の集合(undefined ではない)', async () => {
      await trash.moveFolderToTrash('docs/empty');

      expect(await hashes()).toEqual([]);
    });

    it('(F-006 基準 8) フォルダーの実体を読めなければ undefined(派生物を消してよいと判断させない)', async () => {
      await trash.moveFolderToTrash('docs');
      const aside = path.join(tempRoot, 'aside');
      fs.renameSync(trashDir, aside);
      fs.mkdirSync(trashDir);

      expect(await hashes()).toBeUndefined();

      fs.rmdirSync(trashDir);
      fs.renameSync(aside, trashDir);
      expect(await hashes()).toEqual(hashesOf(IN_DOCS));
    });
  });
});
