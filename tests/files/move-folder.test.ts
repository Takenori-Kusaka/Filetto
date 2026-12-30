import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MoveError, openFileKeys, openFileMover } from '../../src/files/index.js';
import type { FileKeys, FileMover, MoveErrorCode } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { OutsideRootError, openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

const REST = { via: 'rest' } as const;
/** Every file has a stable ID, except for docs/no-key.txt */
const FILES = ['docs/a.txt', 'docs/no-key.txt', 'docs/sub/c.txt', 'docs/sub/deep/日本語.txt', 'docs2/a.txt', 'plain.txt'];
const KEYED = FILES.filter((file) => file !== 'docs/no-key.txt');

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
        lines.push(`file ${relative} ${createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')}`);
      }
    }
  }
  walk(root, '');
  return lines.sort();
}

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
  expect((error as MoveError).code).toBe(code);
  return error as MoveError;
}

describe('フォルダーの名前の変更と移動(openFileMover・moveFolder)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledger: Ledger;
  let source: SourceRoot;
  let history: History;
  let fileKeys: FileKeys;
  let mover: FileMover;
  /** path → stable ID, before the operation */
  let keys: Map<string, string>;

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  /** Everything on the disk except for the files of the ledger */
  function disk(): string[] {
    return snapshot(tempRoot).filter((line) => !/^\w+ +ledger(\/| |$)/.test(line));
  }

  /** The whole table of the stable IDs. A row that is left behind shows up as well */
  function keyTable(): object[] {
    return ledger.all('SELECT path, file_key FROM file_keys ORDER BY path');
  }

  /** Runs the call, which must fail and change nothing. Returns what was thrown. */
  async function failsWithoutTrace(call: () => Promise<unknown>): Promise<unknown> {
    const before = { disk: disk(), keys: keyTable(), history: history.list() };
    const error = await rejection(call);
    expect({ disk: disk(), keys: keyTable(), history: history.list() }).toEqual(before);
    return error;
  }

  /** The IDs below `from` must be at the same place below `to`, and all the others where they were */
  function expectKeysMoved(from: string, to: string): void {
    const expected = [...keys].map(([file, key]) => ({ path: file.startsWith(`${from}/`) ? `${to}${file.slice(from.length)}` : file, file_key: key }));
    expect(keyTable()).toEqual(expected.sort((a, b) => (a.path < b.path ? -1 : 1)));
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-move-folder-')));
    sourceDir = path.join(tempRoot, 'source');
    for (const folder of ['docs/sub/deep', 'docs/empty', 'docs2', 'archive']) fs.mkdirSync(sourceFile(folder), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'outside'));
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    for (const file of FILES) fs.writeFileSync(sourceFile(file), `content of ${file}\n`);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    history = openHistory({ ledger });
    fileKeys = openFileKeys(ledger);
    keys = new Map(KEYED.map((file) => [file, fileKeys.assign(file)]));
    source = await openSourceRoot(sourceDir);
    mover = openFileMover({ source, history, fileKeys });
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('フォルダーの中の識別子(FileKeys.under)', () => {
    it('(F-006 基準 7・8) 子孫の対応だけを、パスの昇順で返す', () => {
      for (const file of ['docs/sub.txt', 'docs-x/a.txt', 'docs.txt', 'docs', 'x/docs/a.txt']) fileKeys.assign(file);

      expect(fileKeys.under('docs')).toEqual(
        ['docs/a.txt', 'docs/sub.txt', 'docs/sub/c.txt', 'docs/sub/deep/日本語.txt'].map((file) => ({ path: file, fileKey: fileKeys.find(file) })),
      );
      expect(fileKeys.under('archive')).toEqual([]);
    });

    it.each([
      ['_', 'a_b', 'axb'],
      ['%', 'a%b', 'axxb'],
      ['*', 'a[x]b', 'axb'],
    ])('(F-006 基準 7・8) フォルダーの名前の記号(%s)を、検索の型として読まない', (_label, folder, similar) => {
      const fileKey = fileKeys.assign(`${folder}/f.txt`);
      fileKeys.assign(`${similar}/f.txt`);

      expect(fileKeys.under(folder)).toEqual([{ path: `${folder}/f.txt`, fileKey }]);
    });
  });

  describe('成功', () => {
    it.each([
      ['同じ親の中(名前の頭が元と同じ)', 'docs', 'docs-2', 'rename'],
      ['深い所の、同じ親の中', 'docs/sub', 'docs/renamed', 'rename'],
      ['違う親へ', 'docs/sub', 'archive/sub', 'move'],
      ['無い親の中へ', 'docs', 'new/親/docs', 'move'],
    ] as const)('(F-006 基準 7) 中の項目と識別子ごと動かし、記録は 1 件: %s', async (_label, from, to, kind) => {
      const contents = snapshot(sourceFile(from));
      const others = (): string[] => snapshot(sourceDir).filter((line) => ![from, to, 'new'].some((folder) => new RegExp(`^\\w+ +${folder}(/| |$)`).test(line)));
      const othersBefore = others();

      const result = await mover.moveFolder(from, to, { via: 'mcp' });

      expect(result).toEqual({ kind, from, to });
      expect(fs.existsSync(sourceFile(from))).toBe(false);
      expect(snapshot(sourceFile(to))).toEqual(contents);
      expect(others()).toEqual(othersBefore);
      expectKeysMoved(from, to);
      const records = history.list();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind, pathBefore: from, pathAfter: to, via: 'mcp' });
    });

    it('(F-006 基準 7) 区切りが \\ のパスも受け付け、整えたパスで返して記録する', async () => {
      expect(await mover.moveFolder('.\\docs\\sub', 'archive\\sub', REST)).toEqual({ kind: 'move', from: 'docs/sub', to: 'archive/sub' });

      expectKeysMoved('docs/sub', 'archive/sub');
      expect(history.list()[0]).toMatchObject({ pathBefore: 'docs/sub', pathAfter: 'archive/sub' });
    });

    it('(F-006 基準 7) 空のフォルダーも動かせる', async () => {
      await mover.moveFolder('docs/empty', 'archive/empty', REST);

      expect(fs.readdirSync(sourceFile('archive/empty'))).toEqual([]);
      expect(fs.existsSync(sourceFile('docs/empty'))).toBe(false);
    });

    it('(F-006 基準 7) 実体を複製しない(中のファイルの inode が同じ)', async (context) => {
      const before = fs.statSync(sourceFile('docs/sub/c.txt'), { bigint: true }).ino;
      if (before === 0n) {
        // The file system does not report inode numbers (some Windows volumes).
        context.skip();
        return;
      }

      await mover.moveFolder('docs', 'archive/docs', REST);

      expect(fs.statSync(sourceFile('archive/docs/sub/c.txt'), { bigint: true }).ino).toBe(before);
    });

    it.each([
      ['docs', 'Docs'],
      ['docs/sub', 'docs/SUB'],
    ])('(F-006 基準 7) 大文字と小文字だけが違う名前へ変えられる。ディスク上の表記も識別子の対応も新しい名前になり、記録は 1 件: %s → %s', async (from, to) => {
      const renamed = snapshot(sourceDir).map((line) => line.replace(new RegExp(`^(\\w+ +)${from}(?=/| |$)`), `$1${to}`));

      expect(await mover.moveFolder(from, to, REST)).toEqual({ kind: 'rename', from, to });

      // The names come from the listing of the folders, so this holds on every file system
      expect(snapshot(sourceDir)).toEqual(renamed.sort());
      expectKeysMoved(from, to);
      const records = history.list();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind: 'rename', pathBefore: from, pathAfter: to });
    });

    it('(F-006 基準 7) 2 回続けて動かし、元の名前へ戻しても、識別子は同じファイルに付いている', async () => {
      const before = { disk: disk(), keys: keyTable() };

      await mover.moveFolder('docs', 'archive/x', REST);
      await mover.moveFolder('archive/x/sub', 'sub', REST);
      await mover.moveFolder('sub', 'archive/x/sub', REST);
      await mover.moveFolder('archive/x', 'docs', REST);

      expect({ disk: disk(), keys: keyTable() }).toEqual(before);
      expect(history.list()).toHaveLength(4);
    });
  });

  describe('拒むとき', () => {
    it('(F-006 基準 7) 元が無ければ not-found で、先の親フォルダーも作らない', async () => {
      expectMoveError(await failsWithoutTrace(() => mover.moveFolder('docs/no-such', 'new/deep/x', REST)), 'not-found');
    });

    it.each([
      ['ファイル', 'docs/a.txt'],
      ['フォルダーを指すリンク', 'link'],
      ['原本ディレクトリそのもの', ''],
    ])('(F-006 基準 7) 元が%sなら not-a-directory で、何も変えない', async (_label, from) => {
      fs.symlinkSync(sourceFile('docs2'), sourceFile('link'), 'junction');

      expectMoveError(await failsWithoutTrace(() => mover.moveFolder(from, 'archive/x', REST)), 'not-a-directory');
    });

    it.each([
      ['自分自身', 'docs'],
      ['違う書き方の自分自身', 'archive/..//docs/.'],
      ['すぐ中', 'docs/x'],
      ['無いフォルダーを挟んだ中', 'docs/new/deep/x'],
      ['中に既に在るフォルダー', 'docs/sub'],
    ])('(F-006 基準 10) 先が%sなら into-itself で、何も変えない', async (_label, to) => {
      expectMoveError(await failsWithoutTrace(() => mover.moveFolder('docs', to, REST)), 'into-itself');
    });

    it('(F-006 基準 10) リンクを通って自分の中を指しても into-itself', async () => {
      fs.symlinkSync(sourceFile('docs/sub'), sourceFile('archive/link'), 'junction');

      expectMoveError(await failsWithoutTrace(() => mover.moveFolder('docs', 'archive/link/x', REST)), 'into-itself');
    });

    it('(F-006 基準 10) 大文字と小文字を区別しないディスクでは、違う表記で自分の中を指しても into-itself', async (context) => {
      if (!fs.existsSync(sourceFile('DOCS'))) {
        context.skip();
        return;
      }

      expectMoveError(await failsWithoutTrace(() => mover.moveFolder('docs', 'DOCS/x', REST)), 'into-itself');
    });

    it.each([
      ['ファイル', 'plain.txt'],
      ['中身の在るフォルダー', 'docs2'],
      // rename() of POSIX replaces an empty folder without an error
      ['空のフォルダー', 'archive'],
      ['先の無いリンク', 'dangling'],
      ['原本ディレクトリそのもの', ''],
    ])('(F-006 基準 9) 先に%sが在れば conflict で、path は先のパス。何も変えない', async (_label, to) => {
      fs.symlinkSync(path.join(tempRoot, 'gone'), sourceFile('dangling'), 'junction');

      const error = await failsWithoutTrace(() => mover.moveFolder('docs/sub', to, REST));

      expect(expectMoveError(error, 'conflict').path).toBe(to);
    });

    it('(F-006 基準 9) 大文字と小文字を区別するディスクで、表記だけが違う別のフォルダーが在れば conflict で、何も変えない', async (context) => {
      if (fs.existsSync(sourceFile('Docs'))) {
        context.skip();
        return;
      }
      fs.mkdirSync(sourceFile('Docs'));

      const error = await failsWithoutTrace(() => mover.moveFolder('docs', 'Docs', REST));

      expect(expectMoveError(error, 'conflict').path).toBe('Docs');
    });

    it('Windows で使えない名前は、途中の段でも、どの OS でも invalid-name で、何も変えない', async () => {
      for (const to of ['a<b', 'archive/a:b', 'a?b', 'a\u0001b', 'item.', 'item ', 'CON', 'archive/nul', 'com1.x', 'LPT9', 'a|b/item', 'new./item']) {
        const error = await failsWithoutTrace(() => mover.moveFolder('docs', to, REST));
        expect(error, JSON.stringify(to)).toBeInstanceOf(MoveError);
        expect(error, JSON.stringify(to)).toMatchObject({ code: 'invalid-name' });
      }
    });

    it('(F-006 基準 11) 元か先が原本ディレクトリの外を指せば OutsideRootError で、何も変えない', async () => {
      for (const outside of ['../outside', 'docs/../../outside/x', path.join(tempRoot, 'outside')]) {
        expect(await failsWithoutTrace(() => mover.moveFolder(outside, 'archive/x', REST)), `from ${outside}`).toBeInstanceOf(OutsideRootError);
        expect(await failsWithoutTrace(() => mover.moveFolder('docs', outside, REST)), `to ${outside}`).toBeInstanceOf(OutsideRootError);
      }
    });

    it('(F-006 基準 11) 先の親がリンクで外へ出るときは失敗し、外へ動かさず、外に何も作らない', async () => {
      fs.symlinkSync(path.join(tempRoot, 'outside'), sourceFile('archive/link'), 'junction');

      for (const to of ['archive/link/x', 'archive/link/new/deep/x']) await failsWithoutTrace(() => mover.moveFolder('docs', to, REST));
    });
  });

  describe('途中で完了できないとき', () => {
    it.each([
      ['名前の変更', 'docs-2'],
      ['大文字と小文字だけの変更(表記も戻る)', 'Docs'],
      ['空のフォルダーの中への移動', 'archive/docs'],
      ['無い親の中への移動(作った親も残さない)', 'archive/new/deep/docs'],
    ])('(F-006 基準 12) 履歴に記録できなければ failed で、ディスクも識別子の対応も元へ戻る: %s', async (_label, to) => {
      const unwritable: History = {
        ...history,
        record: () => {
          throw new Error('the ledger is not available');
        },
      };
      const failing = openFileMover({ source, history: unwritable, fileKeys });

      expectMoveError(await failsWithoutTrace(() => failing.moveFolder('docs', to, REST)), 'failed');

      // The same operation succeeds once the history can be written
      await mover.moveFolder('docs', to, REST);
      expectKeysMoved('docs', to);
    });

    it('(F-006 基準 12) 先の親がファイルで置けないときは MoveError で、何も変えない', async () => {
      expect(await failsWithoutTrace(() => mover.moveFolder('docs', 'plain.txt/docs', REST))).toBeInstanceOf(MoveError);
    });

    it('(F-006 基準 7・12) 先のパスに、もう無いファイルの対応が残っていても、動かすファイルの識別子は、どれも元の内容を指し続ける', async () => {
      // A file that was removed outside Filetto leaves its row behind
      const stale = fileKeys.assign('archive/docs/sub/c.txt');
      const contentsByKey = (): Map<string, string | undefined> =>
        new Map(
          [...keys.values()].map((key) => {
            const current = fileKeys.pathOf(key);
            return [key, current === undefined || !fs.existsSync(sourceFile(current)) ? undefined : fs.readFileSync(sourceFile(current), 'utf8')];
          }),
        );
      const before = contentsByKey();
      expect([...before.values()]).not.toContain(undefined);

      // The contract does not say whether this fails. In both cases no file may lose its ID
      await mover.moveFolder('docs', 'archive/docs', REST).catch((error: unknown) => expectMoveError(error, 'failed'));

      expect(contentsByKey()).toEqual(before);
      expect([...keys.values()]).not.toContain(stale);
      expect(fs.existsSync(sourceFile('docs'))).not.toBe(fs.existsSync(sourceFile('archive/docs')));
    });
  });
});
