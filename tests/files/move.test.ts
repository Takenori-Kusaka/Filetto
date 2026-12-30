import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MoveError, openFileKeys, openFileMover } from '../../src/files/index.js';
import type { FileKeys, FileMover, MoveErrorCode } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { LedgerError, openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { OutsideRootError, openSourceRoot } from '../../src/storage/index.js';

const A_CONTENT = 'content of docs/a.txt \u2014 zzq-8\n';
const B_CONTENT = 'content of docs/b.txt\n';
const README_CONTENT = 'hello filetto\n';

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
        lines.push(`file ${relative} ${createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')}`);
      }
    }
  }
  walk(root, '');
  return lines.sort();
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

function expectMoveError(error: unknown, code: MoveErrorCode): MoveError {
  expect(error).toBeInstanceOf(MoveError);
  expect(error).toBeInstanceOf(Error);
  expect((error as MoveError).code).toBe(code);
  return error as MoveError;
}

describe('リネームと移動(openFileMover・move)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledgerPath: string;
  let ledgers: Ledger[];
  let now: Date;

  interface Opened {
    readonly mover: FileMover;
    readonly history: History;
    readonly ledger: Ledger;
  }

  function clock(): Date {
    return new Date(now.getTime());
  }

  function newLedger(): Ledger {
    const ledger = openLedger({ path: ledgerPath });
    ledgers.push(ledger);
    return ledger;
  }

  async function open(): Promise<Opened> {
    const ledger = newLedger();
    const history = openHistory({ ledger, clock });
    const source = await openSourceRoot(sourceDir);
    const mover = openFileMover({ source, history });
    return { mover, history, ledger };
  }

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  /** Everything below the temporary root except the ledger's own files. */
  function snapshotAll(): string[] {
    return snapshot(tempRoot).filter((line) => !line.includes(' ledger/'));
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-move-')));
    sourceDir = path.join(tempRoot, 'source');
    ledgerPath = path.join(tempRoot, 'ledger', 'ledger.db');
    fs.mkdirSync(path.join(sourceDir, 'docs', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'archive'));
    fs.mkdirSync(path.join(tempRoot, 'trash'));
    fs.mkdirSync(path.dirname(ledgerPath));
    fs.writeFileSync(path.join(sourceDir, 'a.txt'), README_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'other.txt'), B_CONTENT);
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

  describe('[6] リネーム', () => {
    it("F-001/AC-13 move('docs/a.txt', 'docs/b.txt') の後、docs/b.txt が元の内容で在り、docs/a.txt は無い", async () => {
      const { mover } = await open();

      await mover.move('docs/a.txt', 'docs/b.txt', { via: 'rest' });

      expect(fs.readFileSync(sourceFile('docs/b.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
    });

    it("F-001/AC-13 戻り値は { kind: 'rename', from: 'docs/a.txt', to: 'docs/b.txt' }", async () => {
      const { mover } = await open();

      const result = await mover.move('docs/a.txt', 'docs/b.txt', { via: 'rest' });

      expect(result).toEqual({ kind: 'rename', from: 'docs/a.txt', to: 'docs/b.txt' });
    });

    it('F-001/AC-13 操作履歴の最新の記録に、変更前の名前(pathBefore)が kind: rename・via: rest で残る', async () => {
      const { mover, history } = await open();
      now = new Date('2026-03-01T10:20:30.456Z');

      await mover.move('docs/a.txt', 'docs/b.txt', { via: 'rest' });

      const records = history.list();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        at: '2026-03-01T10:20:30.456Z',
        kind: 'rename',
        pathBefore: 'docs/a.txt',
        pathAfter: 'docs/b.txt',
        via: 'rest',
      });
    });
  });

  describe('[7] 移動', () => {
    it("F-001/AC-14 ディレクトリが違う move('docs/a.txt', 'archive/a.txt') は kind: 'move' で、変更前のパスが操作履歴に残る", async () => {
      const { mover, history } = await open();

      const result = await mover.move('docs/a.txt', 'archive/a.txt', { via: 'rest' });

      expect(result).toEqual({ kind: 'move', from: 'docs/a.txt', to: 'archive/a.txt' });
      expect(fs.readFileSync(sourceFile('archive/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      const records = history.list();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind: 'move', pathBefore: 'docs/a.txt', pathAfter: 'archive/a.txt' });
    });

    it("F-001/AC-14 ディレクトリも名前も違う('docs/a.txt' → 'archive/z.txt')場合も 'move'", async () => {
      const { mover, history } = await open();

      const result = await mover.move('docs/a.txt', 'archive/z.txt', { via: 'rest' });

      expect(result).toEqual({ kind: 'move', from: 'docs/a.txt', to: 'archive/z.txt' });
      expect(fs.readFileSync(sourceFile('archive/z.txt'), 'utf8')).toBe(A_CONTENT);
      expect(history.list()[0]).toMatchObject({ kind: 'move', pathBefore: 'docs/a.txt', pathAfter: 'archive/z.txt' });
    });

    it("F-001/AC-13 原本ディレクトリの直下どうし('a.txt' → 'b.txt')は 'rename'", async () => {
      const { mover, history } = await open();

      const result = await mover.move('a.txt', 'b.txt', { via: 'rest' });

      expect(result).toEqual({ kind: 'rename', from: 'a.txt', to: 'b.txt' });
      expect(fs.readFileSync(sourceFile('b.txt'), 'utf8')).toBe(README_CONTENT);
      expect(fs.existsSync(sourceFile('a.txt'))).toBe(false);
      expect(history.list()[0]).toMatchObject({ kind: 'rename', pathBefore: 'a.txt', pathAfter: 'b.txt' });
    });
  });

  describe('[8] 変更後の親ディレクトリが無い', () => {
    it("F-001/AC-14 'docs/a.txt' → 'new/deep/a.txt' は、親ディレクトリを作って移動する", async () => {
      const { mover, history } = await open();
      expect(fs.existsSync(path.join(sourceDir, 'new'))).toBe(false);

      const result = await mover.move('docs/a.txt', 'new/deep/a.txt', { via: 'rest' });

      expect(result).toEqual({ kind: 'move', from: 'docs/a.txt', to: 'new/deep/a.txt' });
      expect(fs.statSync(path.join(sourceDir, 'new', 'deep')).isDirectory()).toBe(true);
      expect(fs.readFileSync(sourceFile('new/deep/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(history.list()[0]).toMatchObject({ kind: 'move', pathBefore: 'docs/a.txt', pathAfter: 'new/deep/a.txt' });
    });
  });

  describe('[9] 実体を複製しない', () => {
    it.for([
      ['リネーム', 'docs/b.txt'],
      ['移動', 'archive/a.txt'],
    ] as const)('Task-8 非機能: %s の前後で、ファイルの inode が同じ(メタデータの更新であって複写でない)', async ([, to], context) => {
      const { mover } = await open();
      const before = fs.statSync(sourceFile('docs/a.txt'), { bigint: true }).ino;
      if (before === 0n) {
        // The file system does not report inode numbers (some Windows volumes).
        context.skip();
        return;
      }

      await mover.move('docs/a.txt', to, { via: 'rest' });

      expect(fs.statSync(sourceFile(to), { bigint: true }).ino).toBe(before);
    });
  });

  describe('[10] 呼び出し経路', () => {
    it("F-001/AC-13 via: 'mcp' のリネームは、記録の via が 'mcp'", async () => {
      const { mover, history } = await open();

      await mover.move('docs/a.txt', 'docs/b.txt', { via: 'mcp' });

      expect(history.list()[0]).toMatchObject({ kind: 'rename', pathBefore: 'docs/a.txt', via: 'mcp' });
    });

    it("F-001/AC-14 via: 'mcp' の移動は、記録の via が 'mcp'", async () => {
      const { mover, history } = await open();

      await mover.move('docs/a.txt', 'archive/a.txt', { via: 'mcp' });

      expect(history.list()[0]).toMatchObject({ kind: 'move', pathBefore: 'docs/a.txt', via: 'mcp' });
    });
  });

  describe('[11] from が存在しない', () => {
    it('F-001/AC-27 from が存在しないとき MoveError(not-found)で、原本ディレクトリは変わらず、記録は増えない', async () => {
      const { mover, history } = await open();
      const before = snapshot(sourceDir);

      const error = await rejection(() => mover.move('docs/no-such-file.txt', 'docs/b.txt', { via: 'rest' }));

      expectMoveError(error, 'not-found');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-27 変更後の親ディレクトリが無い場合でも、from が存在しなければ not-found で、ディレクトリは作られない', async () => {
      const { mover, history } = await open();
      const before = snapshot(sourceDir);

      const error = await rejection(() => mover.move('docs/no-such-file.txt', 'new/deep/b.txt', { via: 'rest' }));

      expectMoveError(error, 'not-found');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });
  });

  describe('[12] 変更後のパスが塞がっている', () => {
    it('F-001/AC-28 to にファイルが在るとき MoveError(conflict)で path が変更後のパス。どちらのファイルも変わらず、記録は増えない', async () => {
      const { mover, history } = await open();
      const before = snapshot(sourceDir);

      const error = await rejection(() => mover.move('docs/a.txt', 'docs/other.txt', { via: 'rest' }));

      expect(expectMoveError(error, 'conflict').path).toBe('docs/other.txt');
      expect(fs.readFileSync(sourceFile('docs/other.txt'), 'utf8')).toBe(B_CONTENT);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-28 別のディレクトリの同名のファイルへの移動も conflict で、どちらのファイルも変わらない', async () => {
      const { mover, history } = await open();
      const before = snapshot(sourceDir);

      const error = await rejection(() => mover.move('docs/a.txt', 'a.txt', { via: 'rest' }));

      expect(expectMoveError(error, 'conflict').path).toBe('a.txt');
      expect(fs.readFileSync(sourceFile('a.txt'), 'utf8')).toBe(README_CONTENT);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-28 to にディレクトリが在るときも MoveError(conflict)で、何も変わらず、記録は増えない', async () => {
      const { mover, history } = await open();
      const before = snapshot(sourceDir);

      const error = await rejection(() => mover.move('docs/a.txt', 'docs/sub', { via: 'rest' }));

      expect(expectMoveError(error, 'conflict').path).toBe('docs/sub');
      expect(fs.statSync(sourceFile('docs/sub')).isDirectory()).toBe(true);
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-28 from と to が同じパスのときも MoveError(conflict)で、何も変わらず、記録は増えない', async () => {
      const { mover, history } = await open();
      const before = snapshot(sourceDir);

      const error = await rejection(() => mover.move('docs/a.txt', 'docs/a.txt', { via: 'rest' }));

      expectMoveError(error, 'conflict');
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });
  });

  describe('[13] from がディレクトリ', () => {
    it('Task-8 from がディレクトリのとき MoveError(not-a-file)で、何も変わらない', async () => {
      const { mover, history } = await open();
      const before = snapshot(sourceDir);

      const error = await rejection(() => mover.move('docs/sub', 'docs/sub2', { via: 'rest' }));

      expectMoveError(error, 'not-a-file');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });
  });

  describe('[14] 原本ディレクトリの外', () => {
    it("F-001/AC-31 from が '../x'(実在するファイル)のとき OutsideRootError で、何も変わらず、記録は増えない", async () => {
      fs.writeFileSync(path.join(tempRoot, 'x'), 'outside the source root\n');
      const { mover, history } = await open();
      const before = snapshotAll();

      const error = await rejection(() => mover.move('../x', 'docs/x.txt', { via: 'rest' }));

      expect(error).toBeInstanceOf(OutsideRootError);
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-31 from が絶対パス(原本の外の実在するファイル)のとき OutsideRootError で、何も変わらない', async () => {
      const outside = path.join(tempRoot, 'x');
      fs.writeFileSync(outside, 'outside the source root\n');
      const { mover, history } = await open();
      const before = snapshotAll();

      const error = await rejection(() => mover.move(outside, 'docs/x.txt', { via: 'rest' }));

      expect(error).toBeInstanceOf(OutsideRootError);
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it("F-001/AC-31 to だけが '../x' を指すとき OutsideRootError で、from のファイルは動かず、原本の外に何も現れない", async () => {
      const { mover, history } = await open();
      const before = snapshotAll();

      const error = await rejection(() => mover.move('docs/a.txt', '../x', { via: 'rest' }));

      expect(error).toBeInstanceOf(OutsideRootError);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(path.join(tempRoot, 'x'))).toBe(false);
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });

    it('F-001/AC-31 to だけが絶対パス(原本の外)を指すとき OutsideRootError で、from のファイルは動かない', async () => {
      const outside = path.join(tempRoot, 'outside', 'x.txt');
      const { mover, history } = await open();
      const before = snapshotAll();

      const error = await rejection(() => mover.move('docs/a.txt', outside, { via: 'rest' }));

      expect(error).toBeInstanceOf(OutsideRootError);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(outside)).toBe(false);
      expect(snapshotAll()).toEqual(before);
      expect(history.list()).toHaveLength(0);
    });
  });

  describe('[15] 入力の表記のゆれ', () => {
    it("Task-8 move('docs\\\\a.txt', './docs/b.txt') の戻り値と記録は 'docs/a.txt'・'docs/b.txt'", async () => {
      const { mover, history } = await open();

      const result = await mover.move('docs\\a.txt', './docs/b.txt', { via: 'rest' });

      expect(result).toEqual({ kind: 'rename', from: 'docs/a.txt', to: 'docs/b.txt' });
      expect(history.list()[0]).toMatchObject({ kind: 'rename', pathBefore: 'docs/a.txt', pathAfter: 'docs/b.txt' });
      expect(fs.readFileSync(sourceFile('docs/b.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
    });
  });

  describe('[16] 操作履歴への記録の失敗', () => {
    it('Task-8 台帳を閉じてから move を呼ぶと失敗し、ファイルは from に元の内容で残り、to には何も無い', async () => {
      const { mover, ledger } = await open();
      const before = snapshot(sourceDir);
      ledger.close();

      const error = await rejection(() => mover.move('docs/a.txt', 'docs/b.txt', { via: 'rest' }));

      const isPromised = error instanceof LedgerError || (error instanceof MoveError && error.code === 'failed');
      expect(isPromised, `unexpected error: ${String(error)}`).toBe(true);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(sourceFile('docs/b.txt'))).toBe(false);
      expect(snapshot(sourceDir)).toEqual(before);
    });

    it('Task-8 記録に失敗した移動は、台帳を開き直した後の操作履歴に無い', async () => {
      const { mover, ledger } = await open();
      ledger.close();
      await rejection(() => mover.move('docs/a.txt', 'archive/a.txt', { via: 'rest' }));

      const reopened = openHistory({ ledger: newLedger(), clock });

      expect(reopened.list()).toHaveLength(0);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(sourceFile('archive/a.txt'))).toBe(false);
    });
  });

  describe('[17] fileKey の対応', () => {
    interface OpenedWithKeys extends Opened {
      readonly fileKeys: FileKeys;
    }

    async function openWithKeys(): Promise<OpenedWithKeys> {
      const ledger = newLedger();
      const history = openHistory({ ledger, clock });
      const fileKeys = openFileKeys(ledger);
      const source = await openSourceRoot(sourceDir);
      const mover = openFileMover({ source, history, fileKeys });
      return { mover, history, ledger, fileKeys };
    }

    it.each([
      ['リネーム', 'docs/b.txt'],
      ['移動', 'archive/a.txt'],
    ])('Task-8 fileKey の在るファイルの%sの後、to に同じ fileKey が結び付き、from の対応は無い', async (_label, to) => {
      const { mover, fileKeys } = await openWithKeys();
      const key = fileKeys.assign('docs/a.txt');
      const other = fileKeys.assign('docs/other.txt');

      await mover.move('docs/a.txt', to, { via: 'rest' });

      expect(fileKeys.find(to)).toBe(key);
      expect(fileKeys.find('docs/a.txt')).toBeUndefined();
      expect(fileKeys.find('docs/other.txt')).toBe(other);
    });

    it('Task-8 対応の無いファイルの移動は、fileKey を新しく割り当てない', async () => {
      const { mover, fileKeys } = await openWithKeys();

      await mover.move('docs/a.txt', 'archive/a.txt', { via: 'rest' });

      expect(fs.readFileSync(sourceFile('archive/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fileKeys.find('archive/a.txt')).toBeUndefined();
      expect(fileKeys.find('docs/a.txt')).toBeUndefined();
    });

    // Nothing is on the disk at the destination, but the ledger still has a key for that path
    it.each([
      ['リネーム', 'docs/b.txt'],
      ['移動', 'archive/a.txt'],
    ])('DF-006 何も無い to に古い fileKey の対応が残っていても%sは成功し、自分の fileKey を保ち、古い fileKey はどのパスも指さない', async (_label, to) => {
      const { mover, history, fileKeys } = await openWithKeys();
      const key = fileKeys.assign('docs/a.txt');
      const stale = fileKeys.assign(to);

      await mover.move('docs/a.txt', to, { via: 'rest' });

      expect(fs.readFileSync(sourceFile(to), 'utf8')).toBe(A_CONTENT);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(fileKeys.find(to)).toBe(key);
      expect(fileKeys.find('docs/a.txt')).toBeUndefined();
      expect(fileKeys.pathOf(stale)).toBeUndefined();
      expect(history.list()).toHaveLength(1);
    });

    it('DF-006 fileKey の無いファイルを動かしても、to に残っていた古い fileKey を引き継がない', async () => {
      const { mover, history, fileKeys } = await openWithKeys();
      const stale = fileKeys.assign('archive/a.txt');

      await mover.move('docs/a.txt', 'archive/a.txt', { via: 'rest' });

      expect(fs.readFileSync(sourceFile('archive/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(fileKeys.find('archive/a.txt')).toBeUndefined();
      expect(fileKeys.pathOf(stale)).toBeUndefined();
      expect(history.list()).toHaveLength(1);
    });

    it('DF-006 古い fileKey の残る to への移動を履歴に記録できなければ failed で、実体も from と to の fileKey の対応も元へ戻る', async () => {
      const { history, fileKeys } = await openWithKeys();
      const unwritable: History = {
        ...history,
        record: () => {
          throw new Error('the ledger is not available');
        },
      };
      const failing = openFileMover({ source: await openSourceRoot(sourceDir), history: unwritable, fileKeys });
      const key = fileKeys.assign('docs/a.txt');
      const stale = fileKeys.assign('archive/a.txt');
      const before = snapshot(sourceDir);

      const error = await rejection(() => failing.move('docs/a.txt', 'archive/a.txt', { via: 'rest' }));

      expectMoveError(error, 'failed');
      expect(snapshot(sourceDir)).toEqual(before);
      expect(fileKeys.find('docs/a.txt')).toBe(key);
      expect(fileKeys.find('archive/a.txt')).toBe(stale);
      expect(history.list()).toHaveLength(0);
    });
  });
});
