import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/index.js';
import { MoveError, openFileKeys, openFileMover } from '../../src/files/index.js';
import type { FileKeys, FileMover } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { SourceNotFoundError, openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';
import { TrashError, openTrash } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

const A_CONTENT = 'content of docs/a.txt\n';
const LONG_NAME = 'long-file-name-for-alias.txt';

/**
 * Spellings of a file that differ from the name on disk. On a case-sensitive file system none of them exists;
 * on Windows all of them reach the file when they are handed to the file system as they are.
 */
const OTHER_FILE_SPELLINGS: ReadonlyArray<readonly [string, string]> = [
  ['ファイルの名前の大文字と小文字', 'docs/A.TXT'],
  ['拡張子だけの大文字と小文字', 'docs/a.Txt'],
  ['フォルダの大文字と小文字', 'DOCS/a.txt'],
  ['途中のフォルダの大文字と小文字', 'docs/SUB/c.txt'],
  ['直下のファイルの大文字と小文字', 'README.txt'],
  ['代替データストリーム', 'docs/a.txt::$DATA'],
  ['フォルダの代替データストリーム', 'docs::$INDEX_ALLOCATION/a.txt'],
  ['末尾の点', 'docs/a.txt.'],
  ['末尾の空白', 'docs/a.txt '],
  ['8.3 形式の短い名前', 'docs/LONG-F~1.TXT'],
];

const OTHER_FOLDER_SPELLINGS: ReadonlyArray<readonly [string, string]> = [
  ['大文字と小文字', 'DOCS'],
  ['途中のフォルダの大文字と小文字', 'Docs/sub'],
  ['末尾のフォルダの大文字と小文字', 'docs/Sub'],
  ['代替データストリーム', 'docs::$INDEX_ALLOCATION'],
  ['末尾の点', 'docs.'],
];

/** Every directory and file below `root`, with the content of each file. Links are not followed. */
function snapshot(root: string): string[] {
  return fs
    .readdirSync(root, { withFileTypes: true, recursive: true })
    .map((dirent) => {
      const absolute = path.join(dirent.parentPath, dirent.name);
      return `${path.relative(root, absolute)} ${dirent.isFile() ? fs.readFileSync(absolute, 'utf8') : '-'}`;
    })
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

async function textOf(source: SourceRoot, relativePath: string): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of await source.openRead(relativePath)) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

describe('原本の中のものは、ディスクに在る表記でだけ指せる', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledger: Ledger;
  let source: SourceRoot;
  let history: History;
  let fileKeys: FileKeys;
  let mover: FileMover;
  let trash: Trash;
  let app: Hono;

  function absolute(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  function put(relativePath: string, content: string): void {
    fs.mkdirSync(path.dirname(absolute(relativePath)), { recursive: true });
    fs.writeFileSync(absolute(relativePath), content);
  }

  async function send(method: string, target: string, body?: unknown): Promise<Response> {
    const init: RequestInit = { method, headers: { host: '127.0.0.1:8787', 'content-type': 'application/json' } };
    if (body !== undefined) init.body = JSON.stringify(body);
    return await app.request(target, init);
  }

  function filesUrl(relativePath: string): string {
    return `/api/files?path=${encodeURIComponent(relativePath)}`;
  }

  async function expectNotFound(response: Response): Promise<void> {
    const body = (await response.json()) as { error?: { code?: unknown } };
    expect({ status: response.status, code: body.error?.code }).toEqual({ status: 404, code: 'not-found' });
  }

  /** Runs the call and checks that neither the disk, the history nor the trash has changed. */
  async function withoutChange(call: () => Promise<void>): Promise<void> {
    const before = [snapshot(sourceDir), snapshot(trashDir)];
    await call();
    expect([snapshot(sourceDir), snapshot(trashDir)]).toEqual(before);
    expect(history.list()).toEqual([]);
    expect(await trash.list()).toEqual([]);
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-exact-names-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    fs.mkdirSync(trashDir);
    put('readme.txt', 'hello filetto\n');
    put('docs/a.txt', A_CONTENT);
    put(`docs/${LONG_NAME}`, 'long name\n');
    put('docs/sub/c.txt', 'content of docs/sub/c.txt\n');
    fs.mkdirSync(absolute('archive'));

    ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });
    source = await openSourceRoot(sourceDir);
    history = openHistory({ ledger });
    fileKeys = openFileKeys(ledger);
    mover = openFileMover({ source, history, fileKeys });
    trash = await openTrash({ source, trashPath: trashDir, ledger, history });
    app = createApp({ source, mover, history, trash });
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('違う表記のファイル', () => {
    it.each(OTHER_FILE_SPELLINGS)('F-001/AC-1 詳細と読み取りは SourceNotFoundError(%s: %j)', async (_label, spelling) => {
      expect(await rejection(() => source.stat(spelling))).toBeInstanceOf(SourceNotFoundError);
      expect(await rejection(() => textOf(source, spelling))).toBeInstanceOf(SourceNotFoundError);
    });

    it.each(OTHER_FILE_SPELLINGS)('F-001/AC-27 削除は not-found で、何も動かない(%s: %j)', async (_label, spelling) => {
      await withoutChange(async () => {
        const error = await rejection(() => trash.moveToTrash(spelling));
        expect(error).toBeInstanceOf(TrashError);
        expect((error as TrashError).code).toBe('not-found');
        await expectNotFound(await send('DELETE', filesUrl(spelling)));
      });
    });

    it.each(OTHER_FILE_SPELLINGS)('F-001/AC-27 移動は not-found で、何も動かない(%s: %j)', async (_label, spelling) => {
      const key = fileKeys.assign('docs/a.txt');
      await withoutChange(async () => {
        const error = await rejection(() => mover.move(spelling, 'archive/new/moved.txt', { via: 'rest' }));
        expect(error).toBeInstanceOf(MoveError);
        expect((error as MoveError).code).toBe('not-found');
        await expectNotFound(await send('POST', '/api/files/move', { from: spelling, to: 'archive/new/moved.txt' }));
      });
      expect(fileKeys.pathOf(key)).toBe('docs/a.txt');
    });
  });

  describe('違う表記のフォルダ', () => {
    it.each(OTHER_FOLDER_SPELLINGS)('F-001/AC-1 一覧と詳細は SourceNotFoundError、REST は 404(%s: %j)', async (_label, spelling) => {
      expect(await rejection(() => source.list(spelling))).toBeInstanceOf(SourceNotFoundError);
      expect(await rejection(() => source.stat(spelling))).toBeInstanceOf(SourceNotFoundError);
      await expectNotFound(await send('GET', filesUrl(spelling)));
    });
  });

  it('F-001/AC-1 ディスクに在る表記なら、一覧・詳細・読み取り・移動・削除のどれも届く', async () => {
    expect((await source.list('docs')).map((entry) => entry.path)).toEqual(['docs/a.txt', `docs/${LONG_NAME}`, 'docs/sub']);
    expect(await source.stat('docs/a.txt')).toMatchObject({ name: 'a.txt', path: 'docs/a.txt', kind: 'file' });
    expect(await textOf(source, 'docs/a.txt')).toBe(A_CONTENT);
    expect((await send('GET', filesUrl('docs'))).status).toBe(200);
    expect((await send('POST', '/api/files/move', { from: 'docs/a.txt', to: 'archive/a.txt' })).status).toBe(200);
    expect((await send('DELETE', filesUrl('archive/a.txt'))).status).toBe(200);
  });

  describe('リンク(フォルダのジャンクション)を通るパス', () => {
    beforeEach(() => {
      put('real/inner/a.txt', 'behind the link\n');
      fs.symlinkSync(absolute('real/inner'), absolute('Link'), 'junction');
    });

    it('F-001/AC-1 リンクの名前の表記が一致すれば、一覧・詳細・読み取りが届く', async () => {
      expect((await source.list('Link')).map((entry) => entry.path)).toEqual(['Link/a.txt']);
      expect(await source.stat('Link/a.txt')).toMatchObject({ path: 'Link/a.txt', kind: 'file' });
      expect(await textOf(source, 'Link/a.txt')).toBe('behind the link\n');
      expect((await send('GET', filesUrl('Link'))).status).toBe(200);
    });

    it('F-001/AC-14 リンクの名前の表記が一致すれば、移動が届く', async () => {
      expect(await mover.move('Link/a.txt', 'Link/b.txt', { via: 'rest' })).toEqual({ kind: 'rename', from: 'Link/a.txt', to: 'Link/b.txt' });
      expect(fs.readFileSync(absolute('real/inner/b.txt'), 'utf8')).toBe('behind the link\n');
      expect(fs.existsSync(absolute('real/inner/a.txt'))).toBe(false);
    });

    it('F-001/AC-2 リンクの名前の表記が一致すれば、削除が届く', async () => {
      expect(await trash.moveToTrash('Link/a.txt')).toMatchObject({ originalPath: 'Link/a.txt' });
      expect(fs.existsSync(absolute('real/inner/a.txt'))).toBe(false);
    });

    it.each([['LINK/a.txt'], ['link/a.txt'], ['Link/A.TXT']])('F-001/AC-27 違う表記の %j は無いものとして扱い、何も動かない', async (spelling) => {
      expect(await rejection(() => source.stat(spelling))).toBeInstanceOf(SourceNotFoundError);
      expect(await rejection(() => textOf(source, spelling))).toBeInstanceOf(SourceNotFoundError);
      await withoutChange(async () => {
        await expectNotFound(await send('DELETE', filesUrl(spelling)));
        await expectNotFound(await send('POST', '/api/files/move', { from: spelling, to: 'archive/a.txt' }));
      });
      expect(fs.existsSync(absolute('real/inner/a.txt'))).toBe(true);
    });

    it('F-001/AC-27 リンクの先のフォルダの名前と同じ表記でも、リンクの名前と違えば無いものとして扱う', async () => {
      put('real/ALIAS/a.txt', 'behind the alias\n');
      fs.symlinkSync(absolute('real/ALIAS'), absolute('Alias'), 'junction');

      expect(await textOf(source, 'Alias/a.txt')).toBe('behind the alias\n');
      expect(await rejection(() => source.stat('ALIAS/a.txt'))).toBeInstanceOf(SourceNotFoundError);
      expect(await rejection(() => source.list('ALIAS'))).toBeInstanceOf(SourceNotFoundError);
    });
  });
});
