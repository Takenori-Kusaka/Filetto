import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LedgerError, openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { OutsideRootError, openSourceRoot } from '../../src/storage/index.js';
import { TrashError, openTrash } from '../../src/trash/index.js';
import type { Trash, TrashErrorCode, TrashItem } from '../../src/trash/index.js';

const A_CONTENT = 'content of docs/a.txt \u2014 zzq-1\n';
const FORBIDDEN_WORDS: readonly string[] = ['purge', 'remove', 'delete', 'destroy', 'erase', 'unlink', 'empty'];

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Every directory and file below `root` (relative path, '/' separated) with the hash of each file. */
function snapshot(root: string): string[] {
  const lines: string[] = [];
  function walk(directory: string, prefix: string): void {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
      const absolute = path.join(directory, dirent.name);
      if (dirent.isDirectory()) {
        lines.push(`dir  ${relative}`);
        walk(absolute, relative);
      } else {
        lines.push(`file ${relative} ${sha256(fs.readFileSync(absolute))}`);
      }
    }
  }
  walk(root, '');
  return lines.sort();
}

/** Absolute paths of every file below `root`. */
function filesUnder(root: string): string[] {
  const found: string[] = [];
  function walk(directory: string): void {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, dirent.name);
      if (dirent.isDirectory()) walk(absolute);
      else found.push(absolute);
    }
  }
  walk(root);
  return found.sort();
}

function hashesUnder(root: string): string[] {
  return filesUnder(root)
    .map((file) => sha256(fs.readFileSync(file)))
    .sort();
}

/** The call must reject (or throw); returns what was thrown. */
async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must fail, but it succeeded');
}

function expectTrashError(error: unknown, code: TrashErrorCode): void {
  expect(error).toBeInstanceOf(TrashError);
  expect(error).toBeInstanceOf(Error);
  expect((error as TrashError).code).toBe(code);
}

describe('ゴミ箱(openTrash・moveToTrash・list)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledgerPath: string;
  let outsideFile: string;
  let ledgers: Ledger[];
  let now: Date;

  function clock(): Date {
    return new Date(now.getTime());
  }

  function newLedger(): Ledger {
    const ledger = openLedger({ path: ledgerPath });
    ledgers.push(ledger);
    return ledger;
  }

  async function makeTrash(ledger: Ledger = newLedger(), trashPath: string = trashDir): Promise<Trash> {
    const source = await openSourceRoot(sourceDir);
    return await openTrash({ source, trashPath, ledger, clock });
  }

  function writeSource(relativePath: string, content: string | Uint8Array): void {
    const absolute = path.join(sourceDir, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-trash-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    ledgerPath = path.join(tempRoot, 'ledger', 'ledger.db');
    outsideFile = path.join(tempRoot, 'outside', 'x');
    fs.mkdirSync(path.join(sourceDir, 'docs', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'empty-dir'));
    fs.mkdirSync(trashDir);
    fs.mkdirSync(path.dirname(ledgerPath));
    fs.mkdirSync(path.dirname(outsideFile));
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'b.txt'), 'content of docs/b.txt\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'sub', 'c.txt'), 'content of docs/sub/c.txt\n');
    fs.writeFileSync(outsideFile, 'outside');
    ledgers = [];
    now = new Date('2026-01-02T03:04:05.678Z');
  });

  afterEach(() => {
    for (const ledger of ledgers) {
      try {
        ledger.close();
      } catch {
        // cleanup only
      }
    }
    ledgers = [];
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[1] 移動', () => {
    it('F-001/AC-2 moveToTrash の後、原本ディレクトリにファイルは無く、ゴミ箱の下に同じ内容のファイルがちょうど 1 つ在る', async () => {
      const trash = await makeTrash();
      const expectedHash = sha256(fs.readFileSync(sourceFile('docs/a.txt')));

      await trash.moveToTrash('docs/a.txt');

      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(hashesUnder(trashDir).filter((hash) => hash === expectedHash)).toHaveLength(1);
    });

    it('F-001/AC-2 バイト列(テキストでない内容)も、削除前と同じまま移る', async () => {
      const bytes = new Uint8Array(1024);
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 7 + 3) % 256;
      writeSource('docs/data.bin', bytes);
      const trash = await makeTrash();

      await trash.moveToTrash('docs/data.bin');

      expect(fs.existsSync(sourceFile('docs/data.bin'))).toBe(false);
      expect(hashesUnder(trashDir).filter((hash) => hash === sha256(bytes))).toHaveLength(1);
    });

    it('F-001/AC-2 原本ディレクトリのほかのファイルとディレクトリ(docs 自体を含む)は変わらない', async () => {
      const trash = await makeTrash();
      const before = snapshot(sourceDir);
      const removedLine = before.find((line) => line.startsWith('file docs/a.txt '));
      expect(removedLine).toBeDefined();

      await trash.moveToTrash('docs/a.txt');

      expect(snapshot(sourceDir)).toEqual(before.filter((line) => line !== removedLine));
      expect(fs.statSync(path.join(sourceDir, 'docs')).isDirectory()).toBe(true);
    });

    it('F-001/AC-2 ディレクトリに残る最後のファイルを削除しても、そのディレクトリは残る', async () => {
      const trash = await makeTrash();

      await trash.moveToTrash('docs/sub/c.txt');

      expect(fs.existsSync(sourceFile('docs/sub/c.txt'))).toBe(false);
      expect(fs.statSync(path.join(sourceDir, 'docs', 'sub')).isDirectory()).toBe(true);
    });
  });

  describe('[2] 戻り値', () => {
    it('F-001/AC-2 戻り値は originalPath・size・deletedAt・id を持つ TrashItem', async () => {
      const trash = await makeTrash();
      const size = fs.statSync(sourceFile('docs/a.txt')).size;
      expect(size).toBe(Buffer.byteLength(A_CONTENT));

      const item = await trash.moveToTrash('docs/a.txt');

      expect(item.originalPath).toBe('docs/a.txt');
      expect(item.size).toBe(size);
      expect(item.deletedAt).toBe('2026-01-02T03:04:05.678Z');
      expect(typeof item.id).toBe('string');
      expect(item.id.length).toBeGreaterThan(0);
    });

    it.each([
      ['docs\\a.txt'],
      ['./docs/a.txt'],
    ])('F-001/AC-2 入力が %s でも originalPath は docs/a.txt で、ファイルはゴミ箱へ移る', async (input) => {
      const trash = await makeTrash();

      const item = await trash.moveToTrash(input);

      expect(item.originalPath).toBe('docs/a.txt');
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
    });

    it('F-001/AC-2 deletedAt は、削除のたびの clock の値', async () => {
      const trash = await makeTrash();

      now = new Date('2026-03-01T00:00:00.000Z');
      const first = await trash.moveToTrash('docs/a.txt');
      now = new Date('2026-03-01T00:00:01.500Z');
      const second = await trash.moveToTrash('docs/b.txt');

      expect(first.deletedAt).toBe('2026-03-01T00:00:00.000Z');
      expect(second.deletedAt).toBe('2026-03-01T00:00:01.500Z');
    });
  });

  describe('[3] list', () => {
    it('F-001/AC-2 何も削除していなければ list は空', async () => {
      const trash = await makeTrash();

      expect(await trash.list()).toEqual([]);
    });

    it('F-001/AC-2 list は、削除した項目を削除の古い順に返す', async () => {
      const trash = await makeTrash();

      now = new Date('2026-03-01T00:00:00.000Z');
      const first = await trash.moveToTrash('readme.txt');
      now = new Date('2026-03-01T00:00:10.000Z');
      const second = await trash.moveToTrash('docs/sub/c.txt');
      now = new Date('2026-03-01T00:00:20.000Z');
      const third = await trash.moveToTrash('docs/a.txt');

      const items = await trash.list();

      expect(items.map((item) => item.originalPath)).toEqual(['readme.txt', 'docs/sub/c.txt', 'docs/a.txt']);
      expect(items).toEqual([first, second, third]);
    });

    it('F-001/AC-2 台帳を閉じて開き直し、openTrash をやり直しても同じ項目が返る', async () => {
      const firstLedger = newLedger();
      const firstTrash = await makeTrash(firstLedger);
      now = new Date('2026-03-01T00:00:00.000Z');
      await firstTrash.moveToTrash('docs/a.txt');
      now = new Date('2026-03-01T00:00:10.000Z');
      await firstTrash.moveToTrash('readme.txt');
      const before: TrashItem[] = [...(await firstTrash.list())].map((item) => ({ ...item }));
      expect(before).toHaveLength(2);
      firstLedger.close();

      const secondTrash = await makeTrash(newLedger());

      expect(await secondTrash.list()).toEqual(before);
    });
  });

  describe('[4] 上書きしない', () => {
    it('F-001/AC-2 同じパスに新しいファイルを置いてもう一度削除すると、項目は 2 件になり、それぞれの内容が保たれる', async () => {
      const trash = await makeTrash();
      const firstContent = 'first version of x.txt\n';
      const secondContent = 'second version of x.txt, longer than the first\n';

      writeSource('docs/x.txt', firstContent);
      now = new Date('2026-03-01T00:00:00.000Z');
      const first = await trash.moveToTrash('docs/x.txt');
      writeSource('docs/x.txt', secondContent);
      now = new Date('2026-03-01T00:00:10.000Z');
      const second = await trash.moveToTrash('docs/x.txt');

      expect(first.id).not.toBe(second.id);
      const items = await trash.list();
      expect(items).toHaveLength(2);
      expect(items.map((item) => item.originalPath)).toEqual(['docs/x.txt', 'docs/x.txt']);
      expect(items.map((item) => item.size)).toEqual([
        Buffer.byteLength(firstContent),
        Buffer.byteLength(secondContent),
      ]);
      expect(new Set(items.map((item) => item.id)).size).toBe(2);
      expect(filesUnder(trashDir)).toHaveLength(2);
      expect(hashesUnder(trashDir)).toEqual(
        [sha256(Buffer.from(firstContent)), sha256(Buffer.from(secondContent))].sort(),
      );
      expect(fs.existsSync(sourceFile('docs/x.txt'))).toBe(false);
    });

    it('F-001/AC-2 別のディレクトリの同名のファイル(a/x.txt と b/x.txt)を削除しても、互いに上書きしない', async () => {
      const trash = await makeTrash();
      const contentA = 'x.txt in directory a\n';
      const contentB = 'x.txt in directory b\n';
      writeSource('a/x.txt', contentA);
      writeSource('b/x.txt', contentB);

      const first = await trash.moveToTrash('a/x.txt');
      const second = await trash.moveToTrash('b/x.txt');

      expect(first.id).not.toBe(second.id);
      expect((await trash.list()).map((item) => item.originalPath)).toEqual(['a/x.txt', 'b/x.txt']);
      expect(filesUnder(trashDir)).toHaveLength(2);
      expect(hashesUnder(trashDir)).toEqual(
        [sha256(Buffer.from(contentA)), sha256(Buffer.from(contentB))].sort(),
      );
    });
  });

  describe('[5] 実体を複製しない', () => {
    it('Task-4 非機能: 削除の前後でファイルの inode が同じ(移動であって複写でない)', async (context) => {
      const trash = await makeTrash();
      const before = fs.statSync(sourceFile('docs/a.txt'), { bigint: true }).ino;
      if (before === 0n) {
        // The file system does not report inode numbers (some Windows volumes).
        context.skip();
        return;
      }

      await trash.moveToTrash('docs/a.txt');

      const moved = filesUnder(trashDir);
      expect(moved).toHaveLength(1);
      expect(fs.statSync(moved[0] as string, { bigint: true }).ino).toBe(before);
    });
  });

  describe('[6] 存在しないパス', () => {
    it.each([
      ['docs/nope.txt'],
      ['no-such-dir/a.txt'],
      ['nope'],
    ])('F-001/AC-27 存在しないパス %s は TrashError(not-found)で、台帳・原本ディレクトリ・ゴミ箱は変わらない', async (target) => {
      const trash = await makeTrash();
      await trash.moveToTrash('readme.txt');
      const itemsBefore = await trash.list();
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const error = await rejection(() => trash.moveToTrash(target));

      expectTrashError(error, 'not-found');
      expect(await trash.list()).toEqual(itemsBefore);
      expect(await trash.list()).toHaveLength(1);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(snapshot(trashDir)).toEqual(trashBefore);
    });

    it('F-001/AC-27 削除済みのパスをもう一度削除すると TrashError(not-found)で、項目は増えない', async () => {
      const trash = await makeTrash();
      await trash.moveToTrash('docs/a.txt');
      const trashBefore = snapshot(trashDir);

      const error = await rejection(() => trash.moveToTrash('docs/a.txt'));

      expectTrashError(error, 'not-found');
      expect(await trash.list()).toHaveLength(1);
      expect(snapshot(trashDir)).toEqual(trashBefore);
    });
  });

  describe('[7] ファイルでないもの', () => {
    it.each([
      ['ディレクトリ docs', 'docs'],
      ['入れ子のディレクトリ docs/sub', 'docs/sub'],
      ['空のディレクトリ empty-dir', 'empty-dir'],
      ["原本ディレクトリ自体 ''", ''],
    ])('Task-4 %s の moveToTrash は TrashError(not-a-file)で、何も変わらない', async (_label, target) => {
      const trash = await makeTrash();
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const error = await rejection(() => trash.moveToTrash(target));

      expectTrashError(error, 'not-a-file');
      expect(await trash.list()).toEqual([]);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(snapshot(trashDir)).toEqual(trashBefore);
    });
  });

  describe('[8] 原本ディレクトリの外', () => {
    it.each([
      ['../x'],
      ['../outside/x'],
      ['docs/../../outside/x'],
      ['/etc/passwd'],
    ])('F-001/AC-31 原本ディレクトリの外を指すパス %s は OutsideRootError で、何も変わらない', async (target) => {
      const trash = await makeTrash();
      const allBefore = snapshot(tempRoot).filter((line) => !line.includes(' ledger/'));

      const error = await rejection(() => trash.moveToTrash(target));

      expect(error).toBeInstanceOf(OutsideRootError);
      expect(await trash.list()).toEqual([]);
      expect(snapshot(tempRoot).filter((line) => !line.includes(' ledger/'))).toEqual(allBefore);
    });

    it('F-001/AC-31 実在するファイルを指す絶対パスは OutsideRootError で、そのファイルは残る', async () => {
      const trash = await makeTrash();
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const outside = await rejection(() => trash.moveToTrash(outsideFile));
      const inside = await rejection(() => trash.moveToTrash(sourceFile('docs/a.txt')));

      expect(outside).toBeInstanceOf(OutsideRootError);
      expect(inside).toBeInstanceOf(OutsideRootError);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('outside');
      expect(await trash.list()).toEqual([]);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(snapshot(trashDir)).toEqual(trashBefore);
    });
  });

  describe('[9] ゴミ箱の置き場', () => {
    it('Task-4 trashPath が無ければ作り、削除したファイルはその下に入る', async () => {
      const fresh = path.join(tempRoot, 'fresh-trash');
      expect(fs.existsSync(fresh)).toBe(false);

      const trash = await makeTrash(newLedger(), fresh);

      expect(fs.statSync(fresh).isDirectory()).toBe(true);
      await trash.moveToTrash('docs/a.txt');
      expect(hashesUnder(fresh)).toEqual([sha256(Buffer.from(A_CONTENT))]);
    });

    it.each([
      ['原本ディレクトリの中(<原本>/trash)', (): string => path.join(sourceDir, 'trash')],
      ['原本ディレクトリの中の既存のディレクトリ(<原本>/docs)', (): string => path.join(sourceDir, 'docs')],
      ['原本ディレクトリそのもの', (): string => sourceDir],
      ['原本ディレクトリを含む親', (): string => tempRoot],
    ] as ReadonlyArray<readonly [string, () => string]>)(
      'Task-4 trashPath が %s のとき、openTrash は TrashError(invalid-location)',
      async (_label, location) => {
        const error = await rejection(() => makeTrash(newLedger(), location()));

        expectTrashError(error, 'invalid-location');
      },
    );

    it('Task-4 原本ディレクトリに名前が前方一致するだけの隣のディレクトリ(<原本>-trash)は受け付ける', async () => {
      const sibling = `${sourceDir}-trash`;

      const trash = await makeTrash(newLedger(), sibling);
      await trash.moveToTrash('docs/a.txt');

      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(hashesUnder(sibling)).toEqual([sha256(Buffer.from(A_CONTENT))]);
    });
  });

  describe('[10] 物理削除を公開しない', () => {
    it('Task-4 Trash の公開のメンバーの名前に、物理削除に当たる語を含むものが無い', async () => {
      const trash = await makeTrash();
      const names = new Set<string>(Object.keys(trash));
      let prototype: unknown = Object.getPrototypeOf(trash);
      while (prototype !== null && prototype !== undefined && prototype !== Object.prototype) {
        for (const name of Object.getOwnPropertyNames(prototype)) {
          if (name !== 'constructor') names.add(name);
        }
        prototype = Object.getPrototypeOf(prototype);
      }

      // The promised members are visible through the same enumeration, so the check is not vacuous.
      expect([...names]).toEqual(expect.arrayContaining(['moveToTrash', 'list']));
      for (const name of names) {
        for (const word of FORBIDDEN_WORDS) {
          expect(name.toLowerCase().includes(word), `member "${name}" contains "${word}"`).toBe(false);
        }
      }
    });
  });

  describe('[11] 台帳の記録の失敗', () => {
    it('Task-4 台帳を閉じてから moveToTrash を呼ぶと失敗し、ファイルは元のパスに元の内容で残る', async () => {
      const ledger = newLedger();
      const trash = await makeTrash(ledger);
      const sourceBefore = snapshot(sourceDir);
      ledger.close();

      const error = await rejection(() => trash.moveToTrash('docs/a.txt'));

      const isPromised =
        error instanceof LedgerError || (error instanceof TrashError && error.code === 'failed');
      expect(isPromised, `unexpected error: ${String(error)}`).toBe(true);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
    });

    it('Task-4 記録に失敗した削除は、台帳を開き直した後の list に現れない', async () => {
      const ledger = newLedger();
      const trash = await makeTrash(ledger);
      ledger.close();
      await rejection(() => trash.moveToTrash('docs/a.txt'));

      const reopened = await makeTrash(newLedger());

      expect(await reopened.list()).toEqual([]);
    });
  });
});
