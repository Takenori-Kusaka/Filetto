import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import type { AppDeps } from '../../src/api/index.js';
import { MoveError, openFileKeys, openFileMover } from '../../src/files/index.js';
import type { FileMover } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { openTrash, TrashError } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

type Json = Record<string, unknown>;

const NOW = '2026-01-02T03:04:05.678Z';
const FILES = { 'docs/a.txt': 'content of a\n', 'docs/sub/c.txt': '日本語\n', 'docs2/a.txt': 'neighbour\n', 'plain.txt': 'plain\n' };
const DOCS_SIZE = Buffer.byteLength(FILES['docs/a.txt']) + Buffer.byteLength(FILES['docs/sub/c.txt']);

function snapshot(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .map((dirent) => {
      const absolute = path.join(dirent.parentPath, dirent.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      return dirent.isFile() ? `file ${relative} ${createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')}` : `dir  ${relative}`;
    })
    .sort();
}

async function send(app: Hono, method: string, target: string, body?: unknown): Promise<Response> {
  return await app.request(target, {
    method,
    headers: { host: '127.0.0.1:8787', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const moveFolder = (app: Hono, from: string, to: string): Promise<Response> => send(app, 'POST', '/api/folders/move', { from, to });
const removeFolder = (app: Hono, target: string): Promise<Response> => send(app, 'DELETE', `/api/folders?path=${encodeURIComponent(target)}`);

async function expectOk(response: Response): Promise<Json> {
  const body = (await response.json()) as Json;
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
}

async function expectError(response: Response, status: number, code: string): Promise<Json> {
  const body = (await response.json()) as { error?: Json };
  expect({ status: response.status, code: body.error?.['code'] }).toEqual({ status, code });
  expect(typeof body.error?.['message']).toBe('string');
  return body.error as Json;
}

describe('フォルダーの移動・削除・復元の REST API', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledger: Ledger;
  let history: History;
  let mover: FileMover;
  let trash: Trash;
  let deps: AppDeps;
  let app: Hono;

  /** The source and the trash */
  function disk(): string[] {
    return snapshot(tempRoot).filter((line) => !/^\w+ +ledger(\/| |$)/.test(line));
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-folder-api-')));
    sourceDir = path.join(tempRoot, 'source');
    for (const folder of ['docs/sub', 'docs2', 'archive']) fs.mkdirSync(path.join(sourceDir, folder), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.mkdirSync(path.join(tempRoot, 'outside'));
    for (const [file, content] of Object.entries(FILES)) fs.writeFileSync(path.join(sourceDir, file), content);
    const clock = (): Date => new Date(NOW);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    const source = await openSourceRoot(sourceDir);
    const fileKeys = openFileKeys(ledger);
    history = openHistory({ ledger, clock });
    mover = openFileMover({ source, history, fileKeys });
    trash = await openTrash({ source, trashPath: path.join(tempRoot, 'trash'), ledger, clock, fileKeys, history });
    deps = { source, history, fileKeys, retention: { kind: 'days', days: 30 }, clock };
    app = createApp({ ...deps, mover, trash });
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each([
    ['rename', 'docs', '文書 & 1'],
    ['move', 'docs', 'archive/docs'],
  ])('(F-006 基準 7) POST /api/folders/move は 200 で { kind, from, to } を返し、中の項目ごと動かして via: rest で記録する: %s', async (kind, from, to) => {
    const contents = snapshot(path.join(sourceDir, from));

    expect(await expectOk(await moveFolder(app, from, to))).toEqual({ kind, from, to });

    expect(fs.existsSync(path.join(sourceDir, from))).toBe(false);
    expect(snapshot(path.join(sourceDir, to))).toEqual(contents);
    expect(history.list()).toHaveLength(1);
    expect(history.list()[0]).toMatchObject({ kind, pathBefore: from, pathAfter: to, via: 'rest' });
  });

  it("(F-006 基準 8) 削除は 200 で項目を返し、一覧と復元の応答も kind: 'directory' を持つ。復元で元へ戻る", async () => {
    const before = snapshot(sourceDir);

    const item = await expectOk(await removeFolder(app, 'docs'));

    expect(item).toEqual({ id: expect.any(String), originalPath: 'docs', deletedAt: NOW, size: DOCS_SIZE, kind: 'directory' });
    expect(fs.existsSync(path.join(sourceDir, 'docs'))).toBe(false);
    expect(history.list()[0]).toMatchObject({ kind: 'delete', pathBefore: 'docs', via: 'rest' });
    expect((await expectOk(await send(app, 'GET', '/api/trash')))['items']).toEqual([{ ...item, remainingDays: 30 }]);

    expect(await expectOk(await send(app, 'POST', `/api/trash/${String(item['id'])}/restore`))).toEqual(item);
    expect(snapshot(sourceDir)).toEqual(before);
  });

  it('(F-006 基準 8) ファイルの項目の応答には、kind のキーが無い(削除・一覧・復元)', async () => {
    const item = await expectOk(await send(app, 'DELETE', '/api/files?path=plain.txt'));
    const listed = (await expectOk(await send(app, 'GET', '/api/trash')))['items'] as Json[];
    const restored = await expectOk(await send(app, 'POST', `/api/trash/${String(item['id'])}/restore`));

    expect(listed).toHaveLength(1);
    for (const answer of [item, listed[0], restored]) expect(answer).not.toHaveProperty('kind');
  });

  it.each<[string, number, string, string, string]>([
    ['7) 元が無い', 404, 'not-found', 'docs/no-such', 'archive/x'],
    ['7) 元がファイル', 400, 'not-a-directory', 'plain.txt', 'archive/x'],
    ['10) 先が自分自身', 400, 'into-itself', 'docs', 'docs'],
    ['10) 先が自分の中', 400, 'into-itself', 'docs', 'docs/sub/x'],
    ['7) 先が使えない名前', 400, 'invalid-name', 'docs', 'archive/a:b'],
    ['11) 元が原本ディレクトリの外', 400, 'outside-root', '../outside', 'archive/x'],
    ['11) 先が原本ディレクトリの外', 400, 'outside-root', 'docs', '../outside/x'],
  ])('(F-006 基準 %s: 移動は %i(%s)で、何も変えない', async (_label, status, code, from, to) => {
    const before = disk();

    await expectError(await moveFolder(app, from, to), status, code);

    expect(disk()).toEqual(before);
    expect(history.list()).toEqual([]);
  });

  it('(F-006 基準 9) 移動の先に何かが在れば 409(conflict)で、error.path は先のパス。何も変えない', async () => {
    const before = disk();

    for (const to of ['plain.txt', 'docs2', 'archive']) {
      expect((await expectError(await moveFolder(app, 'docs', to), 409, 'conflict'))['path']).toBe(to);
    }

    expect(disk()).toEqual(before);
    expect(history.list()).toEqual([]);
  });

  it.each<[string, number, string, string]>([
    ['8) 無いパス', 404, 'not-found', 'docs/no-such'],
    ['8) ファイル', 400, 'not-a-directory', 'plain.txt'],
    ['8) 原本ディレクトリそのもの', 400, 'not-a-directory', ''],
    ['11) 原本ディレクトリの外', 400, 'outside-root', '../outside'],
  ])('(F-006 基準 %s: 削除は %i(%s)で、何も変えない', async (_label, status, code, target) => {
    const before = disk();

    await expectError(await removeFolder(app, target), status, code);

    expect(disk()).toEqual(before);
    expect(await trash.list()).toEqual([]);
  });

  it('(F-006 基準 8・9) 復元先に何かが在れば 409(conflict)で、error.path は復元先のパス。何も変えない', async () => {
    const item = await expectOk(await removeFolder(app, 'docs'));
    fs.mkdirSync(path.join(sourceDir, 'docs'));
    const before = disk();

    const error = await expectError(await send(app, 'POST', `/api/trash/${String(item['id'])}/restore`), 409, 'conflict');

    expect(error['path']).toBe('docs');
    expect(disk()).toEqual(before);
    expect(await trash.list()).toHaveLength(1);
  });

  it('項目が欠けた要求は 400(invalid-request)で、何も変えない', async () => {
    const before = disk();

    for (const body of [{ from: 'docs' }, { to: 'x' }, {}]) await expectError(await send(app, 'POST', '/api/folders/move', body), 400, 'invalid-request');
    await expectError(await send(app, 'DELETE', '/api/folders'), 400, 'invalid-request');

    expect(disk()).toEqual(before);
  });

  it('部品が無いときは 503(移動は files-unavailable、削除は trash-unavailable)', async () => {
    await expectError(await moveFolder(createApp({ ...deps, trash }), 'docs', 'x'), 503, 'files-unavailable');
    await expectError(await removeFolder(createApp({ ...deps, mover }), 'docs'), 503, 'trash-unavailable');
  });

  it('(F-006 基準 12) 完了できなければ 500(internal)で、内部の文言を返さない', async () => {
    const secret = 'internal detail zzq';
    const failing = createApp({
      ...deps,
      mover: { ...mover, moveFolder: () => Promise.reject(new MoveError('failed', secret)) },
      trash: { ...trash, moveFolderToTrash: () => Promise.reject(new TrashError('failed', secret)) },
    });

    for (const response of [await moveFolder(failing, 'docs', 'x'), await removeFolder(failing, 'docs')]) {
      expect((await expectError(response, 500, 'internal'))['message']).not.toContain('zzq');
    }
  });

  it('ファイルの経路は、フォルダーを、いままでどおり not-a-file で拒む', async () => {
    const before = disk();

    await expectError(await send(app, 'POST', '/api/files/move', { from: 'docs', to: 'x' }), 400, 'not-a-file');
    await expectError(await send(app, 'DELETE', '/api/files?path=docs'), 400, 'not-a-file');

    expect(disk()).toEqual(before);
  });

  it('2 つの経路が、経路の一覧と OpenAPI の文書に載る', async () => {
    const { paths } = (await expectOk(await send(app, 'GET', '/api/openapi.json'))) as { paths: Record<string, Json> };

    expect(paths['/api/folders/move']).toHaveProperty('post');
    expect(paths['/api/folders']).toHaveProperty('delete');
    const routes = listApiRoutes(app).map(({ method, path: route }) => `${method.toUpperCase()} ${route}`);
    expect(routes).toEqual(expect.arrayContaining(['POST /api/folders/move', 'DELETE /api/folders']));
  });
});
