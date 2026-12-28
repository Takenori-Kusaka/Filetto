import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OutsideRootError,
  SourceNotFoundError,
  openSourceRoot,
} from '../../src/storage/index.js';
import type { SourceEntry, SourceRoot } from '../../src/storage/index.js';

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** Paths that point outside the source directory, whatever the directory contains. */
const OUTSIDE_PATHS: ReadonlyArray<readonly [string, string]> = [
  ['.. だけ', '..'],
  ['../x', '../x'],
  ['a/../../x', 'a/../../x'],
  ['a/b/../../../x', 'a/b/../../../x'],
  ['区切りが \\ の ..\\x', '..\\x'],
  ['区切りが混ざった a/..\\..\\x', 'a/..\\..\\x'],
  ['実在するディレクトリを経て外へ出る docs/../../outside/secret.txt', 'docs/../../outside/secret.txt'],
  ['絶対パス /etc/passwd', '/etc/passwd'],
  ['/ だけ', '/'],
  ['// で始まるパス', '//server/share/x'],
  ['\\ で始まるパス', '\\Windows'],
  ['絶対パス C:\\Windows', 'C:\\Windows'],
  ['絶対パス C:/Windows', 'C:/Windows'],
  ['UNC の \\\\server\\share\\x', '\\\\server\\share\\x'],
  ['ドライブ文字つき C:x', 'C:x'],
  ['小文字のドライブ文字つき c:x', 'c:x'],
  ['NUL 文字を含む', 'a\0b'],
  ['NUL 文字で終わる', 'readme.txt\0'],
];

/** Paths that stay inside: [label, input, normalized]. */
const INSIDE_PATHS: ReadonlyArray<readonly [string, string, string]> = [
  ['空文字はルート', '', ''],
  ['. はルート', '.', ''],
  ['そのままの相対パス', 'docs/guide.md', 'docs/guide.md'],
  ['a/./b', 'a/./b', 'a/b'],
  ['a//b', 'a//b', 'a/b'],
  ['a/b/../c', 'a/b/../c', 'a/c'],
  ['./a', './a', 'a'],
  ['a/.. はルートへ戻る', 'a/..', ''],
  ['a/../b', 'a/../b', 'b'],
  ['区切りが \\ の a\\b', 'a\\b', 'a/b'],
  ['区切りが混ざった a\\b/c', 'a\\b/c', 'a/b/c'],
  ['区切りが \\ の a\\b\\..\\c', 'a\\b\\..\\c', 'a/c'],
  ['末尾の区切りを落とす', 'a/b/', 'a/b'],
  ['.. で始まる名前は外ではない', '..hidden/x', '..hidden/x'],
  ['.. を含む名前は外ではない', 'a..b', 'a..b'],
  ['実在しないパスも検査だけは通る', 'no/such/file.txt', 'no/such/file.txt'],
];

function sha256Hex(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

/** The call must fail (sync throw or rejection); returns what it failed with. */
async function failureOf(call: () => unknown): Promise<unknown> {
  let settled = false;
  let caught: unknown;
  try {
    await call();
    settled = true;
  } catch (error) {
    caught = error;
  }
  expect(settled, 'the call must fail, but it succeeded').toBe(false);
  return caught;
}

function expectOutside(error: unknown, requestedPath: string): void {
  expect(error).toBeInstanceOf(OutsideRootError);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(SourceNotFoundError);
  expect((error as OutsideRootError).name).toBe('OutsideRootError');
  expect((error as OutsideRootError).requestedPath).toBe(requestedPath);
}

function expectNotFound(error: unknown, requestedPath: string): void {
  expect(error).toBeInstanceOf(SourceNotFoundError);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(OutsideRootError);
  expect((error as SourceNotFoundError).name).toBe('SourceNotFoundError');
  expect((error as SourceNotFoundError).requestedPath).toBe(requestedPath);
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

interface SnapshotItem {
  readonly path: string;
  readonly kind: 'file' | 'directory' | 'link';
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

/** Every file and directory below `dir`: content hash, size and modification time. Links are not followed. */
function snapshot(dir: string): SnapshotItem[] {
  const items: SnapshotItem[] = [];
  const walk = (current: string, relative: string): void => {
    const names = fs.readdirSync(current).sort();
    for (const name of names) {
      const absolute = path.join(current, name);
      const rel = relative === '' ? name : `${relative}/${name}`;
      const info = fs.lstatSync(absolute);
      if (info.isSymbolicLink()) {
        items.push({ path: rel, kind: 'link', size: 0, mtimeMs: info.mtimeMs, sha256: '' });
      } else if (info.isDirectory()) {
        items.push({ path: rel, kind: 'directory', size: 0, mtimeMs: info.mtimeMs, sha256: '' });
        walk(absolute, rel);
      } else {
        items.push({
          path: rel,
          kind: 'file',
          size: info.size,
          mtimeMs: info.mtimeMs,
          sha256: sha256Hex(fs.readFileSync(absolute)),
        });
      }
    }
  };
  walk(dir, '');
  return items;
}

/** Creates the link, or returns false where the environment does not allow it (EPERM). */
function tryLink(target: string, link: string, type: 'junction' | 'file'): boolean {
  try {
    fs.symlinkSync(target, link, type);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      return false;
    }
    throw error;
  }
}

function publicMembers(target: object): string[] {
  const names = new Set<string>();
  let current: object | null = target;
  while (current !== null && current !== Object.prototype) {
    for (const key of Reflect.ownKeys(current)) {
      if (key !== 'constructor') {
        names.add(String(key));
      }
    }
    current = Reflect.getPrototypeOf(current);
  }
  return [...names].sort();
}

describe('SourceRoot(原本ディレクトリの読み取り)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let outsideDir: string;

  const README = Buffer.from('hello filetto\n', 'utf8');
  const BINARY = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) % 256));
  const GUIDE = Buffer.from('# 手引き\n\n日本語の本文。\n', 'utf8');
  const NOTE = Buffer.from('deep note', 'utf8');
  const SECRET = Buffer.from('outside secret', 'utf8');

  /** The entry the fixture promises for a path, read from the disk. */
  function expectedEntry(relativePath: string): Omit<SourceEntry, 'modifiedAt'> {
    const info = fs.statSync(path.join(sourceDir, ...relativePath.split('/')));
    return {
      name: relativePath.split('/').at(-1) ?? '',
      path: relativePath,
      kind: info.isDirectory() ? 'directory' : 'file',
      size: info.isDirectory() ? 0 : info.size,
    };
  }

  function expectEntry(actual: SourceEntry, relativePath: string): void {
    const { modifiedAt, ...rest } = actual;
    expect(rest).toEqual(expectedEntry(relativePath));
    expect(typeof modifiedAt).toBe('string');
    expect(modifiedAt).toMatch(ISO_UTC);
    const onDisk = fs.statSync(path.join(sourceDir, ...relativePath.split('/'))).mtime.getTime();
    expect(Date.parse(modifiedAt)).toBe(onDisk);
  }

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-'));
    sourceDir = path.join(tempRoot, 'source');
    outsideDir = path.join(tempRoot, 'outside');

    fs.mkdirSync(path.join(sourceDir, 'docs', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'empty'));
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), README);
    fs.writeFileSync(path.join(sourceDir, 'b.bin'), BINARY);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'guide.md'), GUIDE);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'deep', 'note.txt'), NOTE);
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), SECRET);

    // Whole-second, distinct modification times (files first, then directories from the deepest).
    const base = Date.UTC(2024, 0, 2, 3, 4, 5) / 1000;
    const ordered = [
      'readme.txt',
      'b.bin',
      'docs/guide.md',
      'docs/deep/note.txt',
      'docs/deep',
      'docs',
      'empty',
    ];
    ordered.forEach((relative, index) => {
      const time = base + index * 3600;
      fs.utimesSync(path.join(sourceDir, ...relative.split('/')), time, time);
    });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('openSourceRoot', () => {
    it('実在するディレクトリを開くと、rootPath はそのディレクトリの絶対パスになる', async () => {
      const root = await openSourceRoot(sourceDir);

      expect(typeof root.rootPath).toBe('string');
      expect(path.isAbsolute(root.rootPath)).toBe(true);
      expect(fs.realpathSync.native(root.rootPath)).toBe(fs.realpathSync.native(sourceDir));
    });

    it('相対パスで開いても、rootPath は絶対パスになる', async () => {
      const relative = path.relative(process.cwd(), sourceDir);

      const root = await openSourceRoot(relative);

      expect(path.isAbsolute(root.rootPath)).toBe(true);
      expect(fs.realpathSync.native(root.rootPath)).toBe(fs.realpathSync.native(sourceDir));
    });

    it('無いパスを開くと SourceNotFoundError で失敗する', async () => {
      const missing = path.join(tempRoot, 'no-such-directory');

      const error = await failureOf(() => openSourceRoot(missing));

      expectNotFound(error, missing);
      expect(fs.existsSync(missing)).toBe(false);
    });

    it('ファイルを指すパスを開くと SourceNotFoundError で失敗する', async () => {
      const file = path.join(sourceDir, 'readme.txt');

      const error = await failureOf(() => openSourceRoot(file));

      expectNotFound(error, file);
    });
  });

  describe('resolve(パスの検査)', () => {
    it.each(OUTSIDE_PATHS)(
      'F-001/AC-31 resolve は原本ディレクトリの外を指すパスを OutsideRootError で拒む: %s',
      async (_label, requested) => {
        const root = await openSourceRoot(sourceDir);

        const error = catchError(() => root.resolve(requested));

        expectOutside(error, requested);
      },
    );

    it.each(INSIDE_PATHS)(
      '中にとどまるパスは受け入れ、正規化した相対パスを返す: %s',
      async (_label, requested, normalized) => {
        const root = await openSourceRoot(sourceDir);

        expect(root.resolve(requested)).toBe(normalized);
      },
    );

    it('返す相対パスは / 区切りで、先頭に / が付かず、\\ を含まない', async () => {
      const root = await openSourceRoot(sourceDir);

      for (const [, requested] of INSIDE_PATHS) {
        const resolved = root.resolve(requested);
        expect(resolved.startsWith('/')).toBe(false);
        expect(resolved.includes('\\')).toBe(false);
        expect(resolved.split('/').includes('..')).toBe(false);
        expect(resolved.split('/').includes('.')).toBe(false);
      }
    });
  });

  describe('外を指すパスの操作', () => {
    it.each(OUTSIDE_PATHS)(
      'F-001/AC-31 list・stat・openRead は外を指すパスを OutsideRootError で拒む: %s',
      async (_label, requested) => {
        const root = await openSourceRoot(sourceDir);

        expectOutside(await failureOf(() => root.list(requested)), requested);
        expectOutside(await failureOf(() => root.stat(requested)), requested);
        expectOutside(await failureOf(() => root.openRead(requested)), requested);
      },
    );

    it('F-001/AC-31 原本ディレクトリの外に実在するファイルを .. で指しても、内容を読ませない', async () => {
      const root = await openSourceRoot(sourceDir);
      const requested = '../outside/secret.txt';
      expect(fs.existsSync(path.join(sourceDir, ...requested.split('/')))).toBe(true);

      expectOutside(await failureOf(() => root.openRead(requested)), requested);
      expectOutside(await failureOf(() => root.stat(requested)), requested);
      expectOutside(await failureOf(() => root.list('../outside')), '../outside');
    });

    it('F-001/AC-31 中に置かれたディレクトリのリンク(ジャンクション)をたどって外へ出るパスを拒む', async (ctx) => {
      if (!tryLink(outsideDir, path.join(sourceDir, 'link-out'), 'junction')) {
        ctx.skip('ディレクトリのリンクを作れない環境(EPERM)');
        return;
      }
      // The link really leads outside: the test would be vacuous otherwise.
      expect(fs.readFileSync(path.join(sourceDir, 'link-out', 'secret.txt'))).toEqual(SECRET);
      const root = await openSourceRoot(sourceDir);

      expectOutside(await failureOf(() => root.list('link-out')), 'link-out');
      expectOutside(await failureOf(() => root.stat('link-out')), 'link-out');
      expectOutside(
        await failureOf(() => root.stat('link-out/secret.txt')),
        'link-out/secret.txt',
      );
      expectOutside(
        await failureOf(() => root.openRead('link-out/secret.txt')),
        'link-out/secret.txt',
      );
      expectOutside(
        await failureOf(() => root.openRead('link-out\\secret.txt')),
        'link-out\\secret.txt',
      );
    });

    it('F-001/AC-31 中に置かれたファイルのシンボリックリンクをたどって外へ出るパスを拒む', async (ctx) => {
      const link = path.join(sourceDir, 'docs', 'link-file.txt');
      if (!tryLink(path.join(outsideDir, 'secret.txt'), link, 'file')) {
        ctx.skip('ファイルのシンボリックリンクを作れない環境(EPERM)');
        return;
      }
      expect(fs.readFileSync(link)).toEqual(SECRET);
      const root = await openSourceRoot(sourceDir);

      expectOutside(
        await failureOf(() => root.stat('docs/link-file.txt')),
        'docs/link-file.txt',
      );
      expectOutside(
        await failureOf(() => root.openRead('docs/link-file.txt')),
        'docs/link-file.txt',
      );
    });

    it('原本ディレクトリ自体をリンク経由で開いても、中のパスは受け入れる', async (ctx) => {
      const alias = path.join(tempRoot, 'source-alias');
      if (!tryLink(sourceDir, alias, 'junction')) {
        ctx.skip('ディレクトリのリンクを作れない環境(EPERM)');
        return;
      }
      const root = await openSourceRoot(alias);

      const entries = await root.list('');
      expect(entries.map((entry: SourceEntry) => entry.name)).toEqual(['b.bin', 'docs', 'empty', 'readme.txt']);
      expect(await readAll(await root.openRead('docs/guide.md'))).toEqual(GUIDE);
      expectOutside(await failureOf(() => root.list('..')), '..');
    });
  });

  describe('list', () => {
    it('ルートの直下を name の昇順で返す(空文字と . のどちらでも同じ)', async () => {
      const root = await openSourceRoot(sourceDir);

      const byEmpty = await root.list('');
      const byDot = await root.list('.');

      expect(byEmpty.map((entry: SourceEntry) => entry.name)).toEqual(['b.bin', 'docs', 'empty', 'readme.txt']);
      expect(byEmpty.map((entry: SourceEntry) => entry.path)).toEqual(['b.bin', 'docs', 'empty', 'readme.txt']);
      expect(byDot).toEqual(byEmpty);
      for (const entry of byEmpty) {
        expectEntry(entry, entry.path);
      }
    });

    it('各項目は name・path・kind・size・modifiedAt を持つ(ファイルはバイト数、ディレクトリは 0)', async () => {
      const root = await openSourceRoot(sourceDir);

      const entries = await root.list('');
      const byName = new Map(entries.map((entry: SourceEntry) => [entry.name, entry]));

      expect(byName.get('readme.txt')).toMatchObject({
        name: 'readme.txt',
        path: 'readme.txt',
        kind: 'file',
        size: README.length,
      });
      expect(byName.get('b.bin')).toMatchObject({ kind: 'file', size: 4096 });
      expect(byName.get('docs')).toMatchObject({
        name: 'docs',
        path: 'docs',
        kind: 'directory',
        size: 0,
      });
      expect(byName.get('empty')).toMatchObject({ kind: 'directory', size: 0 });
      for (const entry of entries) {
        expect(Object.keys(entry).sort()).toEqual(['kind', 'modifiedAt', 'name', 'path', 'size']);
      }
    });

    it('下の階層の一覧の path は、原本ディレクトリからの相対パス(/ 区切り)になる', async () => {
      const root = await openSourceRoot(sourceDir);

      const docs = await root.list('docs');
      expect(docs.map((entry: SourceEntry) => entry.path)).toEqual(['docs/deep', 'docs/guide.md']);
      expect(docs.map((entry: SourceEntry) => entry.name)).toEqual(['deep', 'guide.md']);
      for (const entry of docs) {
        expectEntry(entry, entry.path);
      }

      const deep = await root.list('docs\\deep');
      expect(deep.map((entry: SourceEntry) => entry.path)).toEqual(['docs/deep/note.txt']);
      expectEntry(deep[0] as SourceEntry, 'docs/deep/note.txt');
    });

    it('正規化の前のパスを渡しても、正規化した path で返す', async () => {
      const root = await openSourceRoot(sourceDir);

      const entries = await root.list('docs/./deep/../');

      expect(entries.map((entry: SourceEntry) => entry.path)).toEqual(['docs/deep', 'docs/guide.md']);
    });

    it('空のディレクトリは空の一覧を返す', async () => {
      const root = await openSourceRoot(sourceDir);

      expect(await root.list('empty')).toEqual([]);
    });

    it('無いパスの一覧は SourceNotFoundError で失敗する', async () => {
      const root = await openSourceRoot(sourceDir);

      expectNotFound(await failureOf(() => root.list('nope')), 'nope');
      expectNotFound(await failureOf(() => root.list('docs/missing')), 'docs/missing');
    });

    it('ファイルを指すパスの一覧は SourceNotFoundError で失敗する', async () => {
      const root = await openSourceRoot(sourceDir);

      expectNotFound(await failureOf(() => root.list('readme.txt')), 'readme.txt');
      expectNotFound(await failureOf(() => root.list('docs/guide.md')), 'docs/guide.md');
    });
  });

  describe('stat', () => {
    it('ファイルの項目を返す', async () => {
      const root = await openSourceRoot(sourceDir);

      const entry = await root.stat('docs/guide.md');

      expect(entry).toMatchObject({
        name: 'guide.md',
        path: 'docs/guide.md',
        kind: 'file',
        size: GUIDE.length,
      });
      expectEntry(entry, 'docs/guide.md');
    });

    it('ディレクトリの項目は kind が directory で size が 0', async () => {
      const root = await openSourceRoot(sourceDir);

      const entry = await root.stat('docs/deep');

      expect(entry).toMatchObject({ name: 'deep', path: 'docs/deep', kind: 'directory', size: 0 });
      expectEntry(entry, 'docs/deep');
    });

    it('ルートの項目は kind が directory で path が空文字', async () => {
      const root = await openSourceRoot(sourceDir);

      for (const requested of ['', '.']) {
        const entry = await root.stat(requested);
        expect(entry.kind).toBe('directory');
        expect(entry.path).toBe('');
        expect(entry.size).toBe(0);
        expect(entry.modifiedAt).toMatch(ISO_UTC);
      }
    });

    it('正規化の前のパス(\\ 区切り・. と .. を含む)でも、正規化した path で返す', async () => {
      const root = await openSourceRoot(sourceDir);

      const entry = await root.stat('docs\\.\\deep\\..\\guide.md');

      expect(entry.path).toBe('docs/guide.md');
      expect(entry.name).toBe('guide.md');
      expect(entry.size).toBe(GUIDE.length);
    });

    it('無いパスは SourceNotFoundError で失敗する', async () => {
      const root = await openSourceRoot(sourceDir);

      expectNotFound(await failureOf(() => root.stat('nope.txt')), 'nope.txt');
      expectNotFound(await failureOf(() => root.stat('docs/deep/none')), 'docs/deep/none');
    });
  });

  describe('openRead', () => {
    it('ファイルの内容を読み取りのストリームで返す(テキスト・バイナリ)', async () => {
      const root = await openSourceRoot(sourceDir);

      const text = await root.openRead('readme.txt');
      expect(text).toBeInstanceOf(Readable);
      expect(await readAll(text)).toEqual(README);

      const binary = await readAll(await root.openRead('b.bin'));
      expect(binary.length).toBe(4096);
      expect(sha256Hex(binary)).toBe(sha256Hex(BINARY));

      expect(await readAll(await root.openRead('docs\\deep\\note.txt'))).toEqual(NOTE);
    });

    it('無いパスは SourceNotFoundError で失敗する', async () => {
      const root = await openSourceRoot(sourceDir);

      expectNotFound(await failureOf(() => root.openRead('nope.txt')), 'nope.txt');
    });

    it('ディレクトリを指すパスは SourceNotFoundError で失敗する', async () => {
      const root = await openSourceRoot(sourceDir);

      expectNotFound(await failureOf(() => root.openRead('docs')), 'docs');
    });
  });

  describe('原本を書き換えない', () => {
    it('F-001/AC-1 SourceRoot の公開のメンバーは rootPath・resolve・list・stat・openRead の 5 つだけ', async () => {
      const root = await openSourceRoot(sourceDir);

      expect(publicMembers(root)).toEqual(['list', 'openRead', 'resolve', 'rootPath', 'stat']);
      expect(typeof root.rootPath).toBe('string');
      expect(typeof root.resolve).toBe('function');
      expect(typeof root.list).toBe('function');
      expect(typeof root.stat).toBe('function');
      expect(typeof root.openRead).toBe('function');
    });

    it('F-001/AC-1 一覧・stat・読み取り・検査を一通り行っても、原本の内容・更新時刻・ファイルの一覧が変わらない', async () => {
      const before = snapshot(tempRoot);
      expect(before.filter((item) => item.kind === 'file').length).toBe(5);

      const root: SourceRoot = await openSourceRoot(sourceDir);
      for (const requested of ['', '.', 'docs', 'docs/deep', 'empty', 'docs\\deep']) {
        await root.list(requested);
      }
      for (const requested of ['', 'readme.txt', 'b.bin', 'docs', 'docs/guide.md', 'docs/deep/note.txt']) {
        await root.stat(requested);
      }
      for (const requested of ['readme.txt', 'b.bin', 'docs/guide.md', 'docs/deep/note.txt']) {
        await readAll(await root.openRead(requested));
      }
      for (const [, requested] of INSIDE_PATHS) {
        root.resolve(requested);
      }
      // Failing operations must not leave anything behind either.
      for (const requested of ['nope', 'docs/missing.txt', 'new-dir/new-file.txt']) {
        await failureOf(() => root.list(requested));
        await failureOf(() => root.stat(requested));
        await failureOf(() => root.openRead(requested));
      }
      for (const [, requested] of OUTSIDE_PATHS) {
        catchError(() => root.resolve(requested));
        await failureOf(() => root.list(requested));
        await failureOf(() => root.stat(requested));
        await failureOf(() => root.openRead(requested));
      }
      // A stream that is opened but not consumed must not change the file.
      const unread = await root.openRead('readme.txt');
      unread.destroy();

      expect(snapshot(tempRoot)).toEqual(before);
    });

    it('F-001/AC-1 原本が読み取り専用でも、一覧・stat・読み取りができる(書き込みの権限を求めない)', async () => {
      const files = ['readme.txt', 'b.bin', 'docs/guide.md', 'docs/deep/note.txt'];
      const directories = ['docs/deep', 'docs', 'empty', ''];
      for (const relative of files) {
        fs.chmodSync(path.join(sourceDir, ...relative.split('/')), 0o444);
      }
      for (const relative of directories) {
        fs.chmodSync(path.join(sourceDir, ...relative.split('/')), 0o555);
      }
      try {
        const before = snapshot(sourceDir);
        const root = await openSourceRoot(sourceDir);

        const entries = await root.list('');
        expect(entries.map((entry: SourceEntry) => entry.name)).toEqual(['b.bin', 'docs', 'empty', 'readme.txt']);
        expect((await root.stat('docs/guide.md')).size).toBe(GUIDE.length);
        expect(await readAll(await root.openRead('readme.txt'))).toEqual(README);
        expect(await readAll(await root.openRead('docs/deep/note.txt'))).toEqual(NOTE);

        expect(snapshot(sourceDir)).toEqual(before);
      } finally {
        for (const relative of [...directories].reverse()) {
          fs.chmodSync(path.join(sourceDir, ...relative.split('/')), 0o755);
        }
        for (const relative of files) {
          fs.chmodSync(path.join(sourceDir, ...relative.split('/')), 0o644);
        }
      }
    });
  });
});

describe('名前が .. で始まるファイル', () => {
  it('F-001/AC-31 原本ディレクトリの直下に在る「..notes.txt」を、外とみなさずに読める', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-dots-')));
    try {
      fs.writeFileSync(path.join(root, '..notes.txt'), 'x');
      const source = await openSourceRoot(root);
      expect((await source.stat('..notes.txt')).size).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
