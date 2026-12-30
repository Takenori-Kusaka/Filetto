import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openFileKeys } from '../../src/files/index.js';
import type { FileKeys } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { LedgerError, openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { TrashError, openTrash } from '../../src/trash/index.js';
import type { Trash, TrashErrorCode, TrashItem } from '../../src/trash/index.js';

const A_CONTENT = 'content of docs/a.txt \u2014 zzq-1\n';
const B_CONTENT = 'content of docs/b.txt\n';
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

describe('ゴミ箱からの復元(restore)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledgerPath: string;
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

  async function makeTrash(ledger: Ledger = newLedger()): Promise<Trash> {
    const source = await openSourceRoot(sourceDir);
    return await openTrash({ source, trashPath: trashDir, ledger, clock });
  }

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  function writeSource(relativePath: string, content: string | Uint8Array): void {
    const absolute = sourceFile(relativePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }

  /** Everything below the temporary root except the ledger's own files. */
  function snapshotAll(): string[] {
    return snapshot(tempRoot).filter((line) => !line.includes(' ledger/'));
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-restore-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    ledgerPath = path.join(tempRoot, 'ledger', 'ledger.db');
    fs.mkdirSync(path.join(sourceDir, 'docs', 'sub'), { recursive: true });
    fs.mkdirSync(trashDir);
    fs.mkdirSync(path.dirname(ledgerPath));
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'b.txt'), B_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'sub', 'c.txt'), 'content of docs/sub/c.txt\n');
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

  describe('[1] 削除前のパスへ戻す', () => {
    it('F-001/AC-5 moveToTrash の後に restore を呼ぶと、docs/a.txt に削除前と同じ内容のファイルが在り、原本ディレクトリ全体が削除の前と一致する', async () => {
      const trash = await makeTrash();
      const before = snapshot(sourceDir);
      const item = await trash.moveToTrash('docs/a.txt');
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);

      await trash.restore(item.id);

      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(snapshot(sourceDir)).toEqual(before);
    });

    it('F-001/AC-5 バイト列(テキストでない内容)も、削除前と同じまま戻る', async () => {
      const bytes = new Uint8Array(1024);
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 7 + 3) % 256;
      writeSource('docs/data.bin', bytes);
      const trash = await makeTrash();
      const before = snapshot(sourceDir);
      const item = await trash.moveToTrash('docs/data.bin');

      await trash.restore(item.id);

      expect(sha256(fs.readFileSync(sourceFile('docs/data.bin')))).toBe(sha256(bytes));
      expect(snapshot(sourceDir)).toEqual(before);
    });
  });

  describe('[2] 戻り値', () => {
    it('F-001/AC-5 restore の戻り値は、削除のときの TrashItem と同じ値(id・originalPath・deletedAt・size)', async () => {
      const trash = await makeTrash();
      now = new Date('2026-03-01T00:00:00.000Z');
      const deleted = await trash.moveToTrash('docs/a.txt');
      const expected: TrashItem = { ...deleted };
      now = new Date('2026-03-02T12:00:00.000Z');

      const restored = await trash.restore(deleted.id);

      expect(restored.id).toBe(expected.id);
      expect(restored.originalPath).toBe('docs/a.txt');
      expect(restored.deletedAt).toBe('2026-03-01T00:00:00.000Z');
      expect(restored.size).toBe(Buffer.byteLength(A_CONTENT));
      expect(restored).toEqual(expected);
    });
  });

  describe('[3] 復元した項目はゴミ箱から無くなる', () => {
    it('F-001/AC-5 復元の後、list にその項目は無く、ゴミ箱のディレクトリにその実体は無い', async () => {
      const trash = await makeTrash();
      const item = await trash.moveToTrash('docs/a.txt');
      expect(await trash.list()).toHaveLength(1);
      expect(filesUnder(trashDir)).toHaveLength(1);

      await trash.restore(item.id);

      const items = await trash.list();
      expect(items).toEqual([]);
      expect(filesUnder(trashDir)).toHaveLength(items.length);
      expect(hashesUnder(trashDir)).not.toContain(sha256(Buffer.from(A_CONTENT)));
    });

    it('F-001/AC-5 台帳を閉じて開き直し、openTrash をやり直しても、復元した項目は現れない', async () => {
      const firstLedger = newLedger();
      const firstTrash = await makeTrash(firstLedger);
      const restoredItem = await firstTrash.moveToTrash('docs/a.txt');
      const keptItem: TrashItem = { ...(await firstTrash.moveToTrash('docs/b.txt')) };
      await firstTrash.restore(restoredItem.id);
      firstLedger.close();

      const secondTrash = await makeTrash(newLedger());

      const items = await secondTrash.list();
      expect(items.map((item) => item.id)).not.toContain(restoredItem.id);
      expect(items).toEqual([keptItem]);
      expect(filesUnder(trashDir)).toHaveLength(items.length);
    });
  });

  describe('[4] ほかの項目は変わらない', () => {
    it('F-001/AC-5 2 つ削除して片方だけ復元すると、もう片方は list に残り、ゴミ箱の実体も内容もそのまま', async () => {
      const trash = await makeTrash();
      now = new Date('2026-03-01T00:00:00.000Z');
      const first = await trash.moveToTrash('docs/a.txt');
      now = new Date('2026-03-01T00:00:10.000Z');
      const second: TrashItem = { ...(await trash.moveToTrash('docs/b.txt')) };

      await trash.restore(first.id);

      const items = await trash.list();
      expect(items).toEqual([second]);
      expect(filesUnder(trashDir)).toHaveLength(items.length);
      expect(hashesUnder(trashDir)).toEqual([sha256(Buffer.from(B_CONTENT))]);
      expect(fs.existsSync(sourceFile('docs/b.txt'))).toBe(false);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
    });
  });

  describe('[5] 実体を複製しない', () => {
    it('Task-5 非機能: 削除の前と復元の後で、ファイルの inode が同じ(移動であって複写でない)', async (context) => {
      const trash = await makeTrash();
      const before = fs.statSync(sourceFile('docs/a.txt'), { bigint: true }).ino;
      if (before === 0n) {
        // The file system does not report inode numbers (some Windows volumes).
        context.skip();
        return;
      }
      const item = await trash.moveToTrash('docs/a.txt');

      await trash.restore(item.id);

      expect(fs.statSync(sourceFile('docs/a.txt'), { bigint: true }).ino).toBe(before);
    });
  });

  describe('[6] 親ディレクトリが無くなっている', () => {
    it('F-001/AC-5 削除の後に docs ディレクトリを消しても、restore は親ディレクトリを作り直して元のパスへ戻す', async () => {
      const trash = await makeTrash();
      const item = await trash.moveToTrash('docs/a.txt');
      fs.rmSync(path.join(sourceDir, 'docs'), { recursive: true, force: true });
      expect(fs.existsSync(path.join(sourceDir, 'docs'))).toBe(false);

      const restored = await trash.restore(item.id);

      expect(restored.originalPath).toBe('docs/a.txt');
      expect(fs.statSync(path.join(sourceDir, 'docs')).isDirectory()).toBe(true);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(await trash.list()).toEqual([]);
    });

    it('F-001/AC-5 入れ子 a/b/c/x.txt を削除した後に a ごと消しても、restore は a/b/c を作り直して元のパスへ戻す', async () => {
      const content = 'nested x.txt\n';
      writeSource('a/b/c/x.txt', content);
      const trash = await makeTrash();
      const item = await trash.moveToTrash('a/b/c/x.txt');
      fs.rmSync(path.join(sourceDir, 'a'), { recursive: true, force: true });
      expect(fs.existsSync(path.join(sourceDir, 'a'))).toBe(false);

      await trash.restore(item.id);

      expect(fs.readFileSync(sourceFile('a/b/c/x.txt'), 'utf8')).toBe(content);
      expect(snapshot(sourceDir).filter((line) => line.includes(' a'))).toEqual(
        ['dir  a', 'dir  a/b', 'dir  a/b/c', `file a/b/c/x.txt ${sha256(Buffer.from(content))}`].sort(),
      );
      expect(await trash.list()).toEqual([]);
    });
  });

  describe('[7] 復元先にファイルが在る', () => {
    it('F-001/AC-6 復元先のパスに別の内容のファイルが在るとき、restore は TrashError(conflict)で、何も変わらない', async () => {
      const trash = await makeTrash();
      const item: TrashItem = { ...(await trash.moveToTrash('docs/a.txt')) };
      const occupant = 'another file placed at docs/a.txt after the deletion\n';
      writeSource('docs/a.txt', occupant);
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const error = await rejection(() => trash.restore(item.id));

      expectTrashError(error, 'conflict' as TrashErrorCode);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(occupant);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(await trash.list()).toEqual([item]);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(hashesUnder(trashDir)).toEqual([sha256(Buffer.from(A_CONTENT))]);
    });
  });

  describe('[8] 復元先にディレクトリが在る', () => {
    it('F-001/AC-6 復元先のパスにディレクトリが在るとき、restore は TrashError(conflict)で、何も変わらない', async () => {
      const trash = await makeTrash();
      const item: TrashItem = { ...(await trash.moveToTrash('docs/a.txt')) };
      fs.mkdirSync(sourceFile('docs/a.txt'));
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const error = await rejection(() => trash.restore(item.id));

      expectTrashError(error, 'conflict' as TrashErrorCode);
      expect(fs.statSync(sourceFile('docs/a.txt')).isDirectory()).toBe(true);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(await trash.list()).toEqual([item]);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(hashesUnder(trashDir)).toEqual([sha256(Buffer.from(A_CONTENT))]);
    });
  });

  describe('[9] 衝突を解いた後', () => {
    it('F-001/AC-6 復元先のファイルを消した後に、同じ id でもう一度 restore を呼ぶと成功する', async () => {
      const trash = await makeTrash();
      const item: TrashItem = { ...(await trash.moveToTrash('docs/a.txt')) };
      writeSource('docs/a.txt', 'occupant\n');
      expectTrashError(await rejection(() => trash.restore(item.id)), 'conflict' as TrashErrorCode);
      fs.rmSync(sourceFile('docs/a.txt'));

      const restored = await trash.restore(item.id);

      expect(restored).toEqual(item);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(await trash.list()).toEqual([]);
      expect(filesUnder(trashDir)).toHaveLength(0);
    });
  });

  describe('[10] ゴミ箱に無い id', () => {
    it.each([
      ['でたらめな文字列', 'no-such-item-zzq'],
      ['空文字', ''],
    ])('F-001/AC-26 %s の restore は TrashError(not-found)で、原本ディレクトリ・ゴミ箱・list は変わらない', async (_label, id) => {
      const trash = await makeTrash();
      await trash.moveToTrash('docs/a.txt');
      const itemsBefore = [...(await trash.list())].map((item) => ({ ...item }));
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const error = await rejection(() => trash.restore(id));

      expectTrashError(error, 'not-found');
      expect(await trash.list()).toEqual(itemsBefore);
      expect(await trash.list()).toHaveLength(1);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(snapshot(trashDir)).toEqual(trashBefore);
    });

    it('F-001/AC-26 既に復元した項目の id の restore は TrashError(not-found)で、原本ディレクトリ・ゴミ箱・list は変わらない', async () => {
      const trash = await makeTrash();
      const restoredItem = await trash.moveToTrash('docs/a.txt');
      await trash.moveToTrash('docs/b.txt');
      await trash.restore(restoredItem.id);
      const itemsBefore = [...(await trash.list())].map((item) => ({ ...item }));
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const error = await rejection(() => trash.restore(restoredItem.id));

      expectTrashError(error, 'not-found');
      expect(await trash.list()).toEqual(itemsBefore);
      expect(await trash.list()).toHaveLength(1);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
    });
  });

  describe('[11] パスの区切りや .. を含む id', () => {
    it.each([
      ['../x'],
      ['a/b'],
      ['..\\x'],
    ])('F-001/AC-26 id が %s でも TrashError(not-found)で、ゴミ箱のディレクトリの外のファイルは動かない', async (id) => {
      // A file beside the trash directory: `<trash>/../x`.
      const neighbour = path.join(tempRoot, 'x');
      fs.writeFileSync(neighbour, 'neighbour of the trash directory\n');
      const trash = await makeTrash();
      await trash.moveToTrash('docs/a.txt');
      const itemsBefore = [...(await trash.list())].map((item) => ({ ...item }));
      const allBefore = snapshotAll();

      const error = await rejection(() => trash.restore(id));

      expectTrashError(error, 'not-found');
      expect(fs.readFileSync(neighbour, 'utf8')).toBe('neighbour of the trash directory\n');
      expect(snapshotAll()).toEqual(allBefore);
      expect(await trash.list()).toEqual(itemsBefore);
    });
  });

  describe('[12] 台帳の更新の失敗', () => {
    it('Task-5 台帳を閉じてから restore を呼ぶと失敗し、復元先にファイルは現れず、ゴミ箱の実体は残る', async () => {
      const ledger = newLedger();
      const trash = await makeTrash(ledger);
      const item = await trash.moveToTrash('docs/a.txt');
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);
      ledger.close();

      const error = await rejection(() => trash.restore(item.id));

      const isPromised =
        error instanceof LedgerError || (error instanceof TrashError && error.code === 'failed');
      expect(isPromised, `unexpected error: ${String(error)}`).toBe(true);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(hashesUnder(trashDir)).toEqual([sha256(Buffer.from(A_CONTENT))]);
    });

    it('Task-5 更新に失敗した復元の項目は、台帳を開き直した後の list に在り、もう一度 restore できる', async () => {
      const ledger = newLedger();
      const trash = await makeTrash(ledger);
      const before = snapshot(sourceDir);
      const item: TrashItem = { ...(await trash.moveToTrash('docs/a.txt')) };
      ledger.close();
      await rejection(() => trash.restore(item.id));

      const reopened = await makeTrash(newLedger());

      expect(await reopened.list()).toEqual([item]);
      const restored = await reopened.restore(item.id);
      expect(restored).toEqual(item);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(snapshot(sourceDir)).toEqual(before);
      expect(await reopened.list()).toEqual([]);
    });
  });

  describe('[13] 同じパスの項目が 2 件', () => {
    const FIRST = 'first version of x.txt\n';
    const SECOND = 'second version of x.txt, longer than the first\n';

    async function deleteTwice(trash: Trash): Promise<readonly [TrashItem, TrashItem]> {
      writeSource('docs/x.txt', FIRST);
      now = new Date('2026-03-01T00:00:00.000Z');
      const first: TrashItem = { ...(await trash.moveToTrash('docs/x.txt')) };
      writeSource('docs/x.txt', SECOND);
      now = new Date('2026-03-01T00:00:10.000Z');
      const second: TrashItem = { ...(await trash.moveToTrash('docs/x.txt')) };
      expect(first.id).not.toBe(second.id);
      return [first, second];
    }

    it('Task-5 1 件目の id で restore すると 1 件目の内容が戻り、その後の 2 件目の restore は conflict', async () => {
      const trash = await makeTrash();
      const [first, second] = await deleteTwice(trash);

      const restored = await trash.restore(first.id);

      expect(restored).toEqual(first);
      expect(fs.readFileSync(sourceFile('docs/x.txt'), 'utf8')).toBe(FIRST);
      expect(await trash.list()).toEqual([second]);

      const error = await rejection(() => trash.restore(second.id));

      expectTrashError(error, 'conflict' as TrashErrorCode);
      expect(fs.readFileSync(sourceFile('docs/x.txt'), 'utf8')).toBe(FIRST);
      expect(await trash.list()).toEqual([second]);
      expect(hashesUnder(trashDir)).toEqual([sha256(Buffer.from(SECOND))]);
    });

    it('Task-5 2 件目の id で restore すると 2 件目の内容が戻り、その後の 1 件目の restore は conflict', async () => {
      const trash = await makeTrash();
      const [first, second] = await deleteTwice(trash);

      const restored = await trash.restore(second.id);

      expect(restored).toEqual(second);
      expect(fs.readFileSync(sourceFile('docs/x.txt'), 'utf8')).toBe(SECOND);
      expect(await trash.list()).toEqual([first]);

      const error = await rejection(() => trash.restore(first.id));

      expectTrashError(error, 'conflict' as TrashErrorCode);
      expect(fs.readFileSync(sourceFile('docs/x.txt'), 'utf8')).toBe(SECOND);
      expect(await trash.list()).toEqual([first]);
      expect(hashesUnder(trashDir)).toEqual([sha256(Buffer.from(FIRST))]);
    });
  });

  describe('[14] 物理削除を公開しない', () => {
    it('Task-5 restore を足した後も、Trash の公開のメンバーの名前に、物理削除に当たる語を含むものが無い', async () => {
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
      expect([...names]).toEqual(expect.arrayContaining(['moveToTrash', 'list', 'restore']));
      for (const name of names) {
        for (const word of FORBIDDEN_WORDS) {
          expect(name.toLowerCase().includes(word), `member "${name}" contains "${word}"`).toBe(false);
        }
      }
    });
  });

  describe('[15] 復元先に古い fileKey の対応が残っている', () => {
    interface OpenedWithKeys {
      readonly trash: Trash;
      /** The same trash, but its operations cannot be recorded in the history */
      readonly unrecordable: Trash;
      readonly fileKeys: FileKeys;
      readonly history: History;
    }

    async function openWithKeys(): Promise<OpenedWithKeys> {
      const ledger = newLedger();
      const fileKeys = openFileKeys(ledger);
      const history = openHistory({ ledger, clock });
      const unwritable: History = {
        ...history,
        record: () => {
          throw new Error('the ledger is not available');
        },
      };
      const parts = { source: await openSourceRoot(sourceDir), trashPath: trashDir, ledger, clock, fileKeys };
      return {
        trash: await openTrash({ ...parts, history }),
        unrecordable: await openTrash({ ...parts, history: unwritable }),
        fileKeys,
        history,
      };
    }

    it('DF-006 何も無い復元先に古い fileKey の対応が残っていても復元は成功し、削除前の fileKey を取り戻し、古い fileKey はどのパスも指さない', async () => {
      const { trash, fileKeys, history } = await openWithKeys();
      const key = fileKeys.assign('docs/a.txt');
      const item = await trash.moveToTrash('docs/a.txt');
      const stale = fileKeys.assign('docs/a.txt');
      expect(stale).not.toBe(key);

      await trash.restore(item.id);

      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fileKeys.find('docs/a.txt')).toBe(key);
      expect(fileKeys.pathOf(stale)).toBeUndefined();
      expect(await trash.list()).toEqual([]);
      expect(history.list().filter((record) => record.kind === 'restore')).toHaveLength(1);
    });

    it('DF-006 fileKey の無いまま削除したファイルを復元しても、復元先に残っていた古い fileKey を引き継がない', async () => {
      const { trash, fileKeys } = await openWithKeys();
      const item = await trash.moveToTrash('docs/a.txt');
      const stale = fileKeys.assign('docs/a.txt');

      await trash.restore(item.id);

      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fileKeys.find('docs/a.txt')).toBeUndefined();
      expect(fileKeys.pathOf(stale)).toBeUndefined();
    });

    it('DF-006 古い fileKey の残るパスへの復元を記録できなければ failed で、ゴミ箱の項目・実体・古い対応は前のまま', async () => {
      const { trash, unrecordable, fileKeys, history } = await openWithKeys();
      const key = fileKeys.assign('docs/a.txt');
      const item = await trash.moveToTrash('docs/a.txt');
      const stale = fileKeys.assign('docs/a.txt');
      const before = snapshotAll();
      const historyBefore = history.list();

      const error = await rejection(() => unrecordable.restore(item.id));

      expectTrashError(error, 'failed');
      expect(snapshotAll()).toEqual(before);
      expect(await trash.list()).toEqual([item]);
      expect(fileKeys.find('docs/a.txt')).toBe(stale);
      expect(fileKeys.pathOf(key)).toBeUndefined();
      expect(history.list()).toEqual(historyBefore);
    });
  });
});
