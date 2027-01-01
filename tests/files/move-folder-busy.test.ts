import { createHash } from 'node:crypto';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MoveError, openFileKeys, openFileMover } from '../../src/files/index.js';
import type { FileMover } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

const REST = { via: 'rest' } as const;
const FILES = ['docs/a.txt', 'docs/sub/c.txt', 'docs/sub/deep/日本語.txt', 'docs2/a.txt'];
const TEST_TIMEOUT_MS = 20_000;

/** Everything below `root`: files with their hash, and folders */
function snapshot(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .map((dirent) => {
      const absolute = path.join(dirent.parentPath, dirent.name);
      const relative = path.relative(root, absolute).replaceAll('\\', '/');
      return dirent.isDirectory() ? `dir  ${relative}` : `file ${relative} ${createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')}`;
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

describe('中のファイルが開いているフォルダーの移動(moveFolder)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledger: Ledger;
  let history: History;
  let mover: FileMover;

  const sourceFile = (relativePath: string): string => path.join(sourceDir, ...relativePath.split('/'));
  const keyTable = (): { path: string; file_key: string }[] =>
    ledger.all('SELECT path, file_key FROM file_keys ORDER BY path') as unknown as { path: string; file_key: string }[];
  const state = (): object => ({ disk: snapshot(sourceDir), keys: keyTable(), history: history.list() });

  /** The call must fail with 'failed' and change nothing. Returns how long it took. */
  async function failsWithoutTrace(call: () => Promise<unknown>): Promise<number> {
    const before = state();
    const start = performance.now();
    const error = await rejection(call);
    const elapsed = performance.now() - start;
    expect(error).toBeInstanceOf(MoveError);
    expect((error as MoveError).code).toBe('failed');
    expect(state()).toEqual(before);
    return elapsed;
  }

  /** Moves docs below a parent that does not exist, and checks that the result is that of an ordinary move */
  async function movesAsUsual(): Promise<void> {
    const to = 'archive/new/docs';
    const contents = snapshot(sourceFile('docs'));
    const keys = keyTable().map((row) => ({ ...row, path: row.path.replace(/^docs\//, `${to}/`) }));

    expect(await mover.moveFolder('docs', to, REST)).toEqual({ kind: 'move', from: 'docs', to });

    expect(fs.existsSync(sourceFile('docs'))).toBe(false);
    expect(snapshot(sourceFile(to))).toEqual(contents);
    expect(keyTable()).toEqual(keys.sort((a, b) => (a.path < b.path ? -1 : 1)));
    expect(history.list()).toHaveLength(1);
    expect(history.list()[0]).toMatchObject({ kind: 'move', pathBefore: 'docs', pathAfter: to, via: 'rest' });
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-move-busy-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.mkdirSync(sourceFile('archive'), { recursive: true });
    for (const file of FILES) {
      fs.mkdirSync(path.dirname(sourceFile(file)), { recursive: true });
      fs.writeFileSync(sourceFile(file), `content of ${file}\n`);
    }
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    history = openHistory({ ledger });
    const fileKeys = openFileKeys(ledger);
    for (const file of FILES) fileKeys.assign(file);
    mover = openFileMover({ source: await openSourceRoot(sourceDir), history, fileKeys });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each(['EPERM', 'EACCES', 'EBUSY'])('最初の 2 回が %s でも、ふつうの移動と同じ結果になる', async (code) => {
    const rename = refuseFolderRename(code, (attempt) => attempt <= 2);

    await movesAsUsual();

    expect(rename.attempts()).toBe(3);
  }, TEST_TIMEOUT_MS);

  it('待っている間もほかの処理が進み、300 ms 後に閉じられると成功する', async () => {
    let open = true;
    // This timer only fires if the wait does not block the event loop
    setTimeout(() => {
      open = false;
    }, 300);
    const rename = refuseFolderRename('EPERM', () => open);

    await movesAsUsual();

    expect(rename.attempts()).toBeGreaterThan(1);
  }, TEST_TIMEOUT_MS);

  it('開いたままなら、約 3 秒待ってから failed になり、何も変わらず、作った親フォルダーも残らない', async () => {
    refuseFolderRename('EPERM', () => true);

    const elapsed = await failsWithoutTrace(() => mover.moveFolder('docs', 'archive/new/deep/docs', REST));

    expect(elapsed).toBeGreaterThan(2_500);
    expect(elapsed).toBeLessThan(6_000);
    expect(fs.readdirSync(sourceFile('archive'))).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it('待っている間に移動先へ空のフォルダーが置かれたら、上書きせず誤りになり、元の中身が残る', async () => {
    const target = sourceFile('archive/docs');
    const before = { docs: snapshot(sourceFile('docs')), keys: keyTable(), history: history.list() };
    let placed: bigint | undefined;
    refuseFolderRename('EPERM', (attempt) => {
      if (attempt === 2) {
        fs.mkdirSync(target);
        placed = fs.statSync(target, { bigint: true }).ino;
      }
      return attempt <= 2;
    });

    expect(await rejection(() => mover.moveFolder('docs', 'archive/docs', REST))).toBeInstanceOf(MoveError);

    expect(placed).toBeDefined();
    expect(fs.readdirSync(target)).toEqual([]);
    expect(fs.statSync(target, { bigint: true }).ino).toBe(placed);
    expect({ docs: snapshot(sourceFile('docs')), keys: keyTable(), history: history.list() }).toEqual(before);
  }, TEST_TIMEOUT_MS);

  it.each(['EIO', 'ENOSPC'])('ほかの誤り(%s)では、待たずに failed になる', async (code) => {
    const rename = refuseFolderRename(code, () => true);

    expect(await failsWithoutTrace(() => mover.moveFolder('docs', 'archive/new/docs', REST))).toBeLessThan(1_500);

    expect(rename.attempts()).toBe(1);
  }, TEST_TIMEOUT_MS);

  it.runIf(process.platform === 'win32')('本物のファイルを開いていても、300 ms 後に閉じられると成功する(Windows)', async () => {
    const rename = vi.spyOn(fs, 'renameSync');
    const descriptor = fs.openSync(sourceFile('docs/sub/c.txt'), 'r');
    setTimeout(() => fs.closeSync(descriptor), 300);

    await movesAsUsual();

    // Windows did refuse the first attempt
    expect(rename.mock.results[0]?.type).toBe('throw');
  }, TEST_TIMEOUT_MS);
});
