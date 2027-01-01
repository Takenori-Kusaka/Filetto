import { createHash } from 'node:crypto';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openFileKeys } from '../../src/files/index.js';
import type { FileKeys } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { openTrash, TrashError } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

const T0 = Date.parse('2026-01-02T03:04:05.678Z');
const FILES = ['docs/a.txt', 'docs/sub/c.txt', 'docs/sub/deep/日本語.txt', 'docs2/a.txt'];
const IN_DOCS = FILES.filter((file) => file.startsWith('docs/'));
const BUSY_CODES = ['EPERM', 'EACCES', 'EBUSY'];
const TEST_TIMEOUT_MS = 20_000;

const contentOf = (file: string): string => `content of ${file}\n`;
const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

/** Everything below `root`: files with their hash, and folders */
function snapshot(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .map((dirent) => {
      const absolute = path.join(dirent.parentPath, dirent.name);
      const relative = path.relative(root, absolute).replaceAll('\\', '/');
      return dirent.isDirectory() ? `dir  ${relative}` : `file ${relative} ${sha256(fs.readFileSync(absolute))}`;
    })
    .sort();
}

/** Renaming a folder throws `code` for as long as `busy` says so (it gets the number of the attempt, from 1) */
function refuseFolderRename(code: string, busy: (attempt: number) => boolean): { attempts: () => number } {
  const original = fs.renameSync;
  let attempts = 0;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (fs.statSync(from).isDirectory()) {
      attempts += 1;
      if (busy(attempts)) throw Object.assign(new Error(`${code}: refused by the test, rename`), { code, syscall: 'rename' });
    }
    original(from, to);
  });
  return { attempts: () => attempts };
}

async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must fail, but it succeeded');
}

describe('中のファイルが開いているフォルダーの削除と復元(openTrash)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledger: Ledger;
  let history: History;
  let fileKeys: FileKeys;
  let trash: Trash;

  const sourceFile = (relativePath: string): string => path.join(sourceDir, ...relativePath.split('/'));
  const keyTable = (): object[] => ledger.all('SELECT path, file_key FROM file_keys ORDER BY path');

  async function state(): Promise<object> {
    return { source: snapshot(sourceDir), trash: snapshot(trashDir), keys: keyTable(), items: await trash.list(), history: history.list() };
  }

  /** The call must fail with 'failed' and change nothing. Returns how long it took. */
  async function failsWithoutTrace(call: () => Promise<unknown>): Promise<number> {
    const before = await state();
    const start = performance.now();
    const error = await rejection(call);
    const elapsed = performance.now() - start;
    expect(error).toBeInstanceOf(TrashError);
    expect((error as TrashError).code).toBe('failed');
    expect(await state()).toEqual(before);
    return elapsed;
  }

  /** Deletes docs, and checks that the result is that of an ordinary deletion */
  async function deletesAsUsual(): Promise<void> {
    const others = snapshot(sourceDir).filter((line) => !/^\w+ +docs(\/| |$)/.test(line));
    const otherKeys = keyTable().filter((row) => !(row as { path: string }).path.startsWith('docs/'));

    const item = await trash.moveFolderToTrash('docs', { via: 'mcp' });

    const size = IN_DOCS.reduce((total, file) => total + Buffer.byteLength(contentOf(file)), 0);
    expect(item).toEqual({ id: expect.any(String), originalPath: 'docs', deletedAt: new Date(T0).toISOString(), size, kind: 'directory' });
    expect(await trash.list()).toEqual([item]);
    expect(snapshot(sourceDir)).toEqual(others);
    const hashes = snapshot(trashDir).filter((line) => line.startsWith('file ')).map((line) => line.slice(line.lastIndexOf(' ') + 1));
    expect(hashes.sort()).toEqual(IN_DOCS.map((file) => sha256(contentOf(file))).sort());
    expect(keyTable()).toEqual(otherKeys);
    expect(history.list()).toHaveLength(1);
    expect(history.list()[0]).toMatchObject({ kind: 'delete', pathBefore: 'docs', pathAfter: null, via: 'mcp' });
  }

  /** Deletes docs, calls `occupy`, restores, and checks that everything is where it was */
  async function restoresAsUsual(occupy: () => void): Promise<void> {
    const before = { disk: snapshot(sourceDir), keys: keyTable() };
    const item = await trash.moveFolderToTrash('docs');
    occupy();

    expect(await trash.restore(item.id, { via: 'mcp' })).toEqual(item);

    expect({ disk: snapshot(sourceDir), keys: keyTable() }).toEqual(before);
    expect(await trash.list()).toEqual([]);
    expect(snapshot(trashDir).filter((line) => line.startsWith('file '))).toEqual([]);
    expect(history.list()).toHaveLength(2);
    expect(history.list()[0]).toMatchObject({ kind: 'restore', pathBefore: 'docs', pathAfter: 'docs', via: 'mcp' });
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-trash-busy-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    for (const file of FILES) {
      fs.mkdirSync(path.dirname(sourceFile(file)), { recursive: true });
      fs.writeFileSync(sourceFile(file), contentOf(file));
    }
    const clock = (): Date => new Date(T0);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    history = openHistory({ ledger, clock });
    fileKeys = openFileKeys(ledger);
    for (const file of FILES) fileKeys.assign(file);
    trash = await openTrash({ source: await openSourceRoot(sourceDir), trashPath: trashDir, ledger, clock, fileKeys, history });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('短い時間の後に閉じられたとき', () => {
    it.each(BUSY_CODES)('削除: 最初の 2 回が %s でも、ふつうの削除と同じ結果になる', async (code) => {
      const rename = refuseFolderRename(code, (attempt) => attempt <= 2);

      await deletesAsUsual();

      expect(rename.attempts()).toBe(3);
    }, TEST_TIMEOUT_MS);

    it.each(BUSY_CODES)('復元: 最初の 2 回が %s でも、ふつうの復元と同じ結果になる', async (code) => {
      let rename: { attempts: () => number } | undefined;

      await restoresAsUsual(() => {
        rename = refuseFolderRename(code, (attempt) => attempt <= 2);
      });

      expect(rename?.attempts()).toBe(3);
    }, TEST_TIMEOUT_MS);

    it('待っている間もほかの処理が進み、300 ms 後に閉じられると削除が成功する', async () => {
      let open = true;
      // This timer only fires if the wait does not block the event loop
      setTimeout(() => {
        open = false;
      }, 300);
      const rename = refuseFolderRename('EPERM', () => open);

      await deletesAsUsual();

      expect(rename.attempts()).toBeGreaterThan(1);
    }, TEST_TIMEOUT_MS);
  });

  describe('開いたままのとき', () => {
    it('削除: 約 3 秒待ってから failed になり、何も変わらない', async () => {
      refuseFolderRename('EPERM', () => true);

      const elapsed = await failsWithoutTrace(() => trash.moveFolderToTrash('docs'));

      expect(elapsed).toBeGreaterThan(2_500);
      expect(elapsed).toBeLessThan(6_000);
    }, TEST_TIMEOUT_MS);

    it('復元: 約 3 秒待ってから failed になり、項目が残り、作った親フォルダーは残らない。後でやり直せる', async () => {
      const item = await trash.moveFolderToTrash('docs/sub/deep');
      fs.rmSync(sourceFile('docs'), { recursive: true });
      refuseFolderRename('EPERM', () => true);

      const elapsed = await failsWithoutTrace(() => trash.restore(item.id));

      expect(elapsed).toBeGreaterThan(2_500);
      expect(elapsed).toBeLessThan(6_000);
      expect(fs.existsSync(sourceFile('docs'))).toBe(false);
      vi.restoreAllMocks();
      await trash.restore(item.id);
      expect(fs.readFileSync(sourceFile('docs/sub/deep/日本語.txt'), 'utf8')).toBe(contentOf('docs/sub/deep/日本語.txt'));
    }, TEST_TIMEOUT_MS);
  });

  it('待っている間に復元先へ空のフォルダーが置かれたら、上書きせず誤りになり、項目と中身がゴミ箱に残る', async () => {
    const item = await trash.moveFolderToTrash('docs');
    const before = { trash: snapshot(trashDir), keys: keyTable(), history: history.list() };
    let placed: bigint | undefined;
    refuseFolderRename('EPERM', (attempt) => {
      if (attempt === 2) {
        fs.mkdirSync(sourceFile('docs'));
        placed = fs.statSync(sourceFile('docs'), { bigint: true }).ino;
      }
      return attempt <= 2;
    });

    expect(await rejection(() => trash.restore(item.id))).toBeInstanceOf(TrashError);

    expect(placed).toBeDefined();
    expect(fs.readdirSync(sourceFile('docs'))).toEqual([]);
    expect(fs.statSync(sourceFile('docs'), { bigint: true }).ino).toBe(placed);
    expect(await trash.list()).toEqual([item]);
    expect({ trash: snapshot(trashDir), keys: keyTable(), history: history.list() }).toEqual(before);
  }, TEST_TIMEOUT_MS);

  it.each(['EIO', 'ENOSPC'])('ほかの誤り(%s)では、待たずに failed になる(削除・復元)', async (code) => {
    const item = await trash.moveFolderToTrash('docs2');
    const rename = refuseFolderRename(code, () => true);

    expect(await failsWithoutTrace(() => trash.moveFolderToTrash('docs'))).toBeLessThan(1_500);
    expect(rename.attempts()).toBe(1);
    expect(await failsWithoutTrace(() => trash.restore(item.id))).toBeLessThan(1_500);
    expect(rename.attempts()).toBe(2);
  }, TEST_TIMEOUT_MS);

  describe.runIf(process.platform === 'win32')('本物のファイルを開いたとき(Windows)', () => {
    /** Opens the file, and closes it after 300 ms */
    function openForAWhile(file: string): void {
      const descriptor = fs.openSync(file, 'r');
      setTimeout(() => fs.closeSync(descriptor), 300);
    }

    it('削除: 300 ms 後に閉じられると成功する', async () => {
      const rename = vi.spyOn(fs, 'renameSync');
      openForAWhile(sourceFile('docs/sub/c.txt'));

      await deletesAsUsual();

      // Windows did refuse the first attempt
      expect(rename.mock.results[0]?.type).toBe('throw');
    }, TEST_TIMEOUT_MS);

    it('復元: 300 ms 後に閉じられると成功する', async () => {
      const rename = vi.spyOn(fs, 'renameSync');

      await restoresAsUsual(() => {
        rename.mockClear();
        const inTrash = fs.readdirSync(trashDir, { recursive: true, encoding: 'utf8' }).find((name) => path.basename(name) === 'c.txt');
        openForAWhile(path.join(trashDir, inTrash ?? 'c.txt is not in the trash'));
      });

      expect(rename.mock.results[0]?.type).toBe('throw');
    }, TEST_TIMEOUT_MS);
  });
});
