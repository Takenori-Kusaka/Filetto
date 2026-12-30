import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CreateError, openFileCreator, openFileKeys } from '../../src/files/index.js';
import type { CreateErrorCode, FileCreator, FileKeys } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { OutsideRootError, openSourceRoot } from '../../src/storage/index.js';

const REST = { via: 'rest' } as const;
const LIMIT = 4 * 1024 * 1024;
const A_CONTENT = 'content of docs/a.txt\n';
/** A whole number of 1/4 seconds, so that every file system in use keeps it exactly */
const OLD = new Date('2020-01-02T03:04:05.250Z');

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Everything below `root`: files with hash and modification time, folders, and links (not followed). */
function snapshot(root: string): string[] {
  const lines: string[] = [];
  function walk(directory: string, prefix: string): void {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
      const absolute = path.join(directory, dirent.name);
      if (dirent.isSymbolicLink()) {
        lines.push(`link ${relative}`);
      } else if (dirent.isDirectory()) {
        lines.push(`dir  ${relative}`);
        walk(absolute, relative);
      } else {
        lines.push(`file ${relative} ${sha256(fs.readFileSync(absolute))} ${Math.round(fs.statSync(absolute).mtimeMs)}`);
      }
    }
  }
  walk(root, '');
  return lines.sort();
}

function totalBytes(root: string): number {
  let total = 0;
  for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
    const absolute = path.join(root, dirent.name);
    total += dirent.isDirectory() ? totalBytes(absolute) : fs.statSync(absolute).size;
  }
  return total;
}

function isPresent(target: string): boolean {
  return fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined;
}

async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must fail, but it succeeded');
}

function expectCreateError(error: unknown, code: CreateErrorCode): CreateError {
  expect(error).toBeInstanceOf(CreateError);
  expect((error as CreateError).code).toBe(code);
  return error as CreateError;
}

async function waitFor(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timed out while waiting for: ${what}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function* chunks(...parts: ReadonlyArray<Uint8Array | string>): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield typeof part === 'string' ? Buffer.from(part) : part;
}

describe('作成・アップロード・コピー(openFileCreator)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let stagingPath: string;
  let ledger: Ledger;
  let history: History;
  let fileKeys: FileKeys;
  let creator: FileCreator;

  async function open(overrides: { history?: History; maxUploadBytes?: number } = {}): Promise<FileCreator> {
    const source = await openSourceRoot(sourceDir);
    return openFileCreator({ source, history, fileKeys, stagingPath, maxUploadBytes: LIMIT, ...overrides });
  }

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  /** The names left in the staging folder */
  function staged(): string[] {
    return fs.existsSync(stagingPath) ? fs.readdirSync(stagingPath) : [];
  }

  /** The source and its surroundings, without the ledger and the staging folder */
  function snapshotAll(): string[] {
    return snapshot(tempRoot).filter((line) => !/^\w+ +(ledger|state)(\/| |$)/.test(line));
  }

  /** Runs the call, which must fail and leave no trace. Returns what was thrown. */
  async function failsWithoutTrace(call: () => Promise<unknown>): Promise<unknown> {
    const before = snapshotAll();
    const error = await rejection(call);
    expect(snapshotAll()).toEqual(before);
    expect(staged()).toEqual([]);
    expect(history.list()).toEqual([]);
    return error;
  }

  /** The three operations, each of them placing something at `to` */
  const placing: ReadonlyArray<readonly [string, (target: FileCreator, to: string) => Promise<unknown>]> = [
    ['createFolder', (target, to) => target.createFolder(to, REST)],
    ['upload', (target, to) => target.upload(to, chunks('new'), REST)],
    ['copy(ファイル)', (target, to) => target.copy('docs/a.txt', to, REST)],
    ['copy(フォルダー)', (target, to) => target.copy('tree', to, REST)],
  ];

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-create-')));
    sourceDir = path.join(tempRoot, 'source');
    stagingPath = path.join(tempRoot, 'state', 'staging');
    fs.mkdirSync(path.join(sourceDir, 'docs', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'tree', 'inner', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'tree', 'empty'));
    fs.mkdirSync(path.join(tempRoot, 'outside'));
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.writeFileSync(sourceFile('docs/a.txt'), A_CONTENT);
    fs.writeFileSync(sourceFile('docs/other.txt'), 'content of docs/other.txt\n');
    fs.writeFileSync(sourceFile('tree/top.txt'), 'top\n');
    fs.writeFileSync(sourceFile('tree/inner/deep/日本語.bin'), Buffer.from([0, 255, 13, 10, 26, 128]));
    fs.writeFileSync(sourceFile('tree/inner/zero.txt'), '');
    fs.writeFileSync(path.join(tempRoot, 'outside', 'secret.txt'), 'secret\n');
    for (const file of ['docs/a.txt', 'tree/top.txt', 'tree/inner/deep/日本語.bin', 'tree/inner/zero.txt']) fs.utimesSync(sourceFile(file), OLD, OLD);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    history = openHistory({ ledger });
    fileKeys = openFileKeys(ledger);
    creator = await open();
  });

  afterEach(() => {
    try {
      ledger.close();
    } catch {
      // cleanup only
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('フォルダーの作成', () => {
    it('(F-006 基準 1・13) 空のフォルダーを作り、整えたパスを返し、create-folder を 1 件記録する', async () => {
      expect(await creator.createFolder('docs\\新しいフォルダー', { via: 'mcp' })).toEqual({ path: 'docs/新しいフォルダー' });

      expect(fs.readdirSync(sourceFile('docs/新しいフォルダー'))).toEqual([]);
      const records = history.list();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind: 'create-folder', pathBefore: 'docs/新しいフォルダー', pathAfter: 'docs/新しいフォルダー', via: 'mcp' });
      expect(staged()).toEqual([]);
    });
  });

  describe('アップロード', () => {
    it('(F-006 基準 2・13) 分かれて届いた内容をそのまま置き、大きさと SHA-256 を返し、upload を 1 件記録する', async () => {
      const parts = [Buffer.from([0, 255, 13, 10, 26]), Buffer.alloc(300_000, 0xa5), Buffer.from('末尾')];
      const whole = Buffer.concat(parts);

      const result = await creator.upload('./docs/new.bin', chunks(...parts), { via: 'rest', expectedSize: whole.length });

      expect(result).toEqual({ path: 'docs/new.bin', size: whole.length, sha256: sha256(whole) });
      expect(sha256(fs.readFileSync(sourceFile('docs/new.bin')))).toBe(sha256(whole));
      const records = history.list();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind: 'upload', pathBefore: 'docs/new.bin', pathAfter: 'docs/new.bin', via: 'rest' });
      expect(staged()).toEqual([]);
    });

    it('(F-006 基準 2) 0 バイトのファイルも置ける', async () => {
      const result = await creator.upload('docs/zero.bin', chunks(), { via: 'rest', expectedSize: 0 });

      expect(result).toEqual({ path: 'docs/zero.bin', size: 0, sha256: sha256('') });
      expect(fs.statSync(sourceFile('docs/zero.bin')).size).toBe(0);
    });

    it('(F-006 基準 3) 受け取っている間、書きかけは stagingPath に在り、原本ディレクトリの中には何も現れない', async () => {
      const before = snapshot(sourceDir);
      let during: string[] | undefined;
      async function* content(): AsyncGenerator<Uint8Array> {
        for (let index = 0; index < 8; index += 1) yield Buffer.alloc(256 * 1024, index);
        await waitFor('the partial file in the staging folder', () => staged().length > 0);
        during = snapshot(sourceDir);
      }

      await creator.upload('docs/new.bin', content(), REST);

      expect(during).toEqual(before);
      expect(fs.statSync(sourceFile('docs/new.bin')).size).toBe(8 * 256 * 1024);
      expect(staged()).toEqual([]);
    });

    it('(F-006 基準 3) 前の起動の書きかけが残っていれば、開いたときに消す', async () => {
      const saved = path.join(tempRoot, 'state', 'saved');
      async function* content(): AsyncGenerator<Uint8Array> {
        for (let index = 0; index < 8; index += 1) yield Buffer.alloc(256 * 1024, index);
        await waitFor('the partial file in the staging folder', () => staged().length > 0);
        fs.cpSync(stagingPath, saved, { recursive: true });
      }
      await creator.upload('docs/new.bin', content(), REST);
      // As if the process had ended in the middle of the upload
      fs.cpSync(saved, stagingPath, { recursive: true });
      expect(staged()).not.toEqual([]);

      await open();

      expect(staged()).toEqual([]);
    });

    it('(F-006 基準 3) 内容が途中で例外を投げたら failed で、何も残さない', async () => {
      async function* broken(): AsyncGenerator<Uint8Array> {
        yield Buffer.alloc(256 * 1024, 1);
        throw new Error('the connection was cut');
      }

      expectCreateError(await failsWithoutTrace(() => creator.upload('docs/new.bin', broken(), REST)), 'failed');
    });

    it.each([
      ['足りない', 'abc', 4],
      ['多い', 'abc', 2],
      ['0 のはずが在る', 'a', 0],
    ])('(F-006 基準 3) 受け取った大きさが expectedSize と違えば(%s)failed で、何も残さない', async (_label, content, expectedSize) => {
      const error = await failsWithoutTrace(() => creator.upload('docs/new.bin', chunks(content), { via: 'rest', expectedSize }));

      expectCreateError(error, 'failed');
    });

    it('(F-006 基準 3) 受け取った後に置けなくても、書きかけを残さない', async () => {
      async function* content(): AsyncGenerator<Uint8Array> {
        yield Buffer.from('new');
        // The parent folder turns into a file while the content arrives
        fs.rmdirSync(sourceFile('docs/sub'));
        fs.writeFileSync(sourceFile('docs/sub'), 'a file now\n');
      }

      expect(await rejection(() => creator.upload('docs/sub/new.bin', content(), REST))).toBeInstanceOf(CreateError);

      expect(fs.readFileSync(sourceFile('docs/sub'), 'utf8')).toBe('a file now\n');
      expect(staged()).toEqual([]);
      expect(history.list()).toEqual([]);
    });

    it('(F-006 基準 4) 上限ちょうどは置ける。1 バイトでも超えたら too-large で、何も残さない', async () => {
      const small = await open({ maxUploadBytes: 8 });

      expectCreateError(await failsWithoutTrace(() => small.upload('docs/over.bin', chunks('12345', '6789'), REST)), 'too-large');
      expect(await small.upload('docs/just.bin', chunks('12345', '678'), REST)).toMatchObject({ size: 8 });
    });

    it('(F-006 基準 9) 受け取っている間に先のパスへ別のファイルが置かれたら、conflict で、そのファイルを変えない', async () => {
      async function* content(): AsyncGenerator<Uint8Array> {
        yield Buffer.from('uploaded');
        fs.writeFileSync(sourceFile('docs/new.bin'), 'placed by someone else');
      }

      const error = await rejection(() => creator.upload('docs/new.bin', content(), REST));

      expect(expectCreateError(error, 'conflict').path).toBe('docs/new.bin');
      expect(fs.readFileSync(sourceFile('docs/new.bin'), 'utf8')).toBe('placed by someone else');
      expect(staged()).toEqual([]);
      expect(history.list()).toEqual([]);
    });
  });

  describe('コピー', () => {
    it('(F-006 基準 5・13) ファイルを、同じ内容と更新時刻で作り、元を変えず、copy を 1 件記録する', async () => {
      const before = snapshot(sourceDir);

      const result = await creator.copy('docs\\a.txt', './docs/b.txt', REST);

      expect(result).toEqual({ kind: 'file', from: 'docs/a.txt', to: 'docs/b.txt' });
      expect(snapshot(sourceDir)).toEqual([...before, `file docs/b.txt ${sha256(A_CONTENT)} ${OLD.getTime()}`].sort());
      const records = history.list();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind: 'copy', pathBefore: 'docs/a.txt', pathAfter: 'docs/b.txt', via: 'rest' });
      expect(staged()).toEqual([]);
    });

    it('(F-006 基準 5) コピーに、元と違う識別子を割り当てる。元の識別子は変わらない', async () => {
      const key = fileKeys.assign('docs/a.txt');

      await creator.copy('docs/a.txt', 'docs/b.txt', REST);

      expect(fileKeys.find('docs/a.txt')).toBe(key);
      expect(fileKeys.find('docs/b.txt')).toEqual(expect.any(String));
      expect(fileKeys.find('docs/b.txt')).not.toBe(key);
    });

    it('(F-006 基準 5) 読み取り専用のファイルもコピーできる', async () => {
      fs.chmodSync(sourceFile('docs/a.txt'), 0o444);
      try {
        await creator.copy('docs/a.txt', 'docs/b.txt', REST);

        expect(fs.readFileSync(sourceFile('docs/b.txt'), 'utf8')).toBe(A_CONTENT);
        expect(Math.round(fs.statSync(sourceFile('docs/b.txt')).mtimeMs)).toBe(OLD.getTime());
        expect(staged()).toEqual([]);
      } finally {
        for (const name of ['docs/a.txt', 'docs/b.txt']) if (isPresent(sourceFile(name))) fs.chmodSync(sourceFile(name), 0o666);
      }
    });

    it('(F-006 基準 6・13) フォルダーを、空のフォルダーも含めて同じ構成・内容・更新時刻で作り、元を変えず、1 件だけ記録する', async () => {
      const before = snapshot(sourceDir);
      const tree = snapshot(sourceFile('tree'));

      // The name starts with the name of the original, but it is not inside it
      const result = await creator.copy('tree', 'tree-2', REST);

      expect(result).toEqual({ kind: 'directory', from: 'tree', to: 'tree-2' });
      expect(snapshot(sourceFile('tree-2'))).toEqual(tree);
      expect(snapshot(sourceDir).filter((line) => !/^\w+ +tree-2/.test(line))).toEqual(before);
      const records = history.list();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind: 'copy', pathBefore: 'tree', pathAfter: 'tree-2', via: 'rest' });
      expect(staged()).toEqual([]);
    });

    it('(F-006 基準 6) フォルダーのコピーは、中身がそろうまで先のパスに現れない', async () => {
      for (let index = 0; index < 100; index += 1) fs.writeFileSync(sourceFile(`tree/inner/${index}.txt`), `file ${index}\n`);
      fs.writeFileSync(sourceFile('tree/large.bin'), Buffer.alloc(8 * 1024 * 1024, 7));
      const expected = totalBytes(sourceFile('tree'));
      const partial: number[] = [];
      let finished = false;
      const watching = (async () => {
        while (!finished) {
          if (isPresent(sourceFile('docs/tree'))) {
            const seen = totalBytes(sourceFile('docs/tree'));
            if (seen !== expected) partial.push(seen);
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      })();

      try {
        await creator.copy('tree', 'docs/tree', REST);
      } finally {
        finished = true;
        await watching;
      }

      expect(partial).toEqual([]);
      expect(totalBytes(sourceFile('docs/tree'))).toBe(expected);
    });

    it('(F-006 基準 6・11) フォルダーの中のシンボリックリンクは写さず、ほかの項目は写す', async () => {
      const tree = snapshot(sourceFile('tree'));
      fs.symlinkSync(path.join(tempRoot, 'outside'), sourceFile('tree/inner/link'), 'junction');

      await creator.copy('tree', 'docs/tree', REST);

      expect(snapshot(sourceFile('docs/tree'))).toEqual(tree);
      expect(fs.readFileSync(path.join(tempRoot, 'outside', 'secret.txt'), 'utf8')).toBe('secret\n');
    });

    it('(F-006 基準 5) 元が無ければ not-found で、何も変えない', async () => {
      expectCreateError(await failsWithoutTrace(() => creator.copy('docs/no-such.txt', 'docs/b.txt', REST)), 'not-found');
    });

    it.each([
      ['自分自身', 'tree', 'tree'],
      ['すぐ中', 'tree', 'tree/copy'],
      ['深い中', 'tree', 'tree/inner/deep/copy'],
      ['原本ディレクトリそのものを、その中へ', '', 'docs/copy'],
    ])('(F-006 基準 10) フォルダーのコピー先が%sなら into-itself で、何も変えない', async (_label, from, to) => {
      expectCreateError(await failsWithoutTrace(() => creator.copy(from, to, REST)), 'into-itself');
    });

    it('(F-006 基準 10) 大文字と小文字を区別しないディスクでは、違う表記で自分の中を指しても into-itself', async (context) => {
      if (!fs.existsSync(sourceFile('TREE'))) {
        context.skip();
        return;
      }

      expectCreateError(await failsWithoutTrace(() => creator.copy('tree', 'TREE/copy', REST)), 'into-itself');
    });

    it('(F-006 基準 9) ファイルを自分自身へコピーすると conflict で、何も変えない', async () => {
      const error = await failsWithoutTrace(() => creator.copy('docs/a.txt', 'docs/a.txt', REST));

      expect(expectCreateError(error, 'conflict').path).toBe('docs/a.txt');
    });

    it('(F-006 基準 9) 同じ先への 2 つのコピーが重なったら、1 つだけが成功し、もう 1 つは conflict', async () => {
      const sources = ['docs/a.txt', 'docs/other.txt'];

      const results = await Promise.allSettled(sources.map((from) => creator.copy(from, 'docs/b.txt', REST)));

      const winner = results.findIndex((result) => result.status === 'fulfilled');
      const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason as unknown] : []));
      expect(failures).toHaveLength(1);
      expectCreateError(failures[0], 'conflict');
      expect(fs.readFileSync(sourceFile('docs/b.txt'))).toEqual(fs.readFileSync(sourceFile(sources[winner] as string)));
      expect(history.list()).toHaveLength(1);
      expect(staged()).toEqual([]);
    });
  });

  describe.each(placing)('先のパスの検査: %s', (_name, place) => {
    it('(F-006 基準 1・2・5・6) 先の親フォルダーが無ければ作る', async () => {
      await place(creator, 'new/deep/item');

      expect(isPresent(sourceFile('new/deep/item'))).toBe(true);
      expect(staged()).toEqual([]);
    });

    it.each([
      ['ファイル', 'docs/other.txt'],
      ['フォルダー', 'docs/sub'],
      ['先の無いリンク', 'docs/dangling'],
      ['原本ディレクトリそのもの', ''],
    ])('(F-006 基準 9) 先に%sが在れば conflict で、path は先のパス。何も変えない', async (_label, to) => {
      fs.symlinkSync(path.join(tempRoot, 'gone'), sourceFile('docs/dangling'), 'junction');

      const error = await failsWithoutTrace(() => place(creator, to));

      expect(expectCreateError(error, 'conflict').path).toBe(to);
    });

    it('(F-006 基準 11) 先が原本ディレクトリの外を指せば OutsideRootError で、ディスクを変えない', async () => {
      for (const to of ['../outside/x', 'docs/../../x', path.join(tempRoot, 'outside', 'x')]) {
        expect(await failsWithoutTrace(() => place(creator, to)), to).toBeInstanceOf(OutsideRootError);
      }
    });

    it('(F-006 基準 11) 先の親がリンクで外へ出るときは failed で、外に何も作らない', async () => {
      fs.symlinkSync(path.join(tempRoot, 'outside'), sourceFile('docs/link'), 'junction');

      for (const to of ['docs/link/x', 'docs/link/new/deep/x']) {
        expectCreateError(await failsWithoutTrace(() => place(creator, to)), 'failed');
      }
    });

    it('(F-006 基準 13) 履歴に記録できなければ failed で、置いたものを消す', async () => {
      const unwritable: History = {
        ...history,
        record: () => {
          throw new Error('the ledger is not available');
        },
      };
      const target = await open({ history: unwritable });

      expectCreateError(await failsWithoutTrace(() => place(target, 'docs/item')), 'failed');
      // A file that comes to this path later is another file
      expect(fileKeys.find('docs/item')).toBeUndefined();
    });

    it.each([
      ['使えない記号', ['docs/a<b', 'docs/a>b', 'docs/a:b', 'docs/a"b', 'docs/a|b', 'docs/a?b', 'docs/a*b']],
      ['制御文字', ['docs/a\u0001b', 'docs/a\nb', 'docs/a\u001fb']],
      ['末尾の . と空白', ['docs/item.', 'docs/item ', 'docs/...']],
      ['予約名', ['docs/CON', 'docs/nul', 'docs/Aux', 'docs/PRN', 'docs/COM1', 'docs/lpt9']],
      ['途中の段', ['CON/item', 'docs/a?b/item', 'docs/new./item', 'new /deep/item']],
    ])('Windows で使えない名前(%s)は、どの OS でも invalid-name で、何も変えない', async (_label, names) => {
      for (const to of names) {
        const error = await failsWithoutTrace(() => place(creator, to));
        expect(error, JSON.stringify(to)).toMatchObject({ code: 'invalid-name' });
        expect(error).toBeInstanceOf(CreateError);
      }
    });

    it('使えない名前に似ていても、使える名前は拒まない', async () => {
      for (const to of ['docs/.hidden', 'docs/a.b c', 'docs/CONSOLE', 'docs/COM10', 'docs/nullable', "docs/(1) & [x] 'y' #%"]) {
        await place(creator, to);
        expect(isPresent(sourceFile(to)), to).toBe(true);
      }
    });
  });

  describe('コピーの元の検査', () => {
    it('(F-006 基準 11) 元が原本ディレクトリの外を指せば OutsideRootError で、ディスクを変えない', async () => {
      for (const from of ['../outside/secret.txt', path.join(tempRoot, 'outside')]) {
        expect(await failsWithoutTrace(() => creator.copy(from, 'docs/x', REST)), from).toBeInstanceOf(OutsideRootError);
      }
    });

    it('(F-006 基準 11) 元がリンクを通って外へ出るときは、失敗し、外の内容を原本ディレクトリへ写さない', async () => {
      fs.symlinkSync(path.join(tempRoot, 'outside'), sourceFile('docs/link'), 'junction');

      await failsWithoutTrace(() => creator.copy('docs/link/secret.txt', 'docs/x', REST));
    });

    it.skipIf(process.platform === 'win32')('名前の検査は先だけに掛け、Windows で使えない名前の元もコピーできる', async () => {
      fs.writeFileSync(sourceFile('tree/a:b?.txt'), 'odd name\n');

      await creator.copy('tree/a:b?.txt', 'docs/plain.txt', REST);
      await creator.copy('tree', 'docs/tree', REST);

      expect(fs.readFileSync(sourceFile('docs/plain.txt'), 'utf8')).toBe('odd name\n');
      expect(fs.readFileSync(sourceFile('docs/tree/a:b?.txt'), 'utf8')).toBe('odd name\n');
    });
  });
});
