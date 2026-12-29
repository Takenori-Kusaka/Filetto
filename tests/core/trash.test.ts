import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type {
  FileBrowser,
  FileBrowserState,
  FileEntry,
  FilettoClient,
  FilettoClientOptions,
  Trash,
  TrashItem,
  TrashState,
} from '../../packages/core/src/index.js';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;
type FetchInit = Parameters<FetchLike>[1];

interface FetchCall {
  readonly input: string;
  readonly init: FetchInit;
  /** upper case; a call without a method reads as GET */
  readonly method: string;
  readonly url: URL;
}

interface FakeFetch {
  readonly fetch: FetchLike;
  readonly calls: FetchCall[];
}

type Answer = Response | Promise<Response>;
type Responder = (call: FetchCall, index: number) => Answer;

const BASE_URL = 'http://localhost:8787';
const CORE_SRC = path.resolve(import.meta.dirname, '..', '..', 'packages', 'core', 'src');
const SERVER_TIMEOUT_MS = 60_000;
const DELETED_AT = '2026-01-02T03:04:05.678Z';
const RESTORE_PATH = /^\/api\/trash\/([^/]+)\/restore$/;
const FORBIDDEN_MEMBER_WORDS = [
  'purge',
  'erase',
  'destroy',
  'unlink',
  'empty',
  'permanent',
  'wipe',
  'notify',
  'subscribeTo',
  'alert',
  'remind',
  'toast',
];

/** Lets already queued callbacks run (no fixed delay). */
async function settle(rounds = 3): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`no item at index ${index} (length ${items.length})`);
  }
  return item;
}

function last<T>(items: readonly T[]): T {
  return at(items, items.length - 1);
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain' } });
}

function failure(status: number, code: string): Response {
  return json(status, { error: { code, message: `zzq message for ${code}` } });
}

function conflict(originalPath: string): Response {
  return json(409, { error: { code: 'conflict', message: 'zzq message for conflict', path: originalPath } });
}

function refused(): Promise<Response> {
  return Promise.reject(new TypeError('fetch failed'));
}

function entriesFor(directory: string): FileEntry[] {
  const prefix = directory === '' ? '' : `${directory}/`;
  return [
    { name: 'a.txt', path: `${prefix}a.txt`, kind: 'file', size: 12, modifiedAt: '2026-01-01T00:00:00.000Z' },
    { name: 'b.txt', path: `${prefix}b.txt`, kind: 'file', size: 34, modifiedAt: '2026-01-03T00:00:00.000Z' },
    { name: 'sub', path: `${prefix}sub`, kind: 'directory', size: 0, modifiedAt: '2026-01-02T00:00:00.000Z' },
  ];
}

function listing(directory: string): Response {
  return json(200, { path: directory, entries: entriesFor(directory) });
}

function trashItems(remaining: readonly [number | null, number | null, number | null] = [29, 3, 30]): TrashItem[] {
  return [
    { id: 't-1', originalPath: 'docs/a.txt', deletedAt: DELETED_AT, size: 12, remainingDays: remaining[0] },
    { id: 't-2', originalPath: 'docs/b.txt', deletedAt: '2026-01-03T00:00:00.000Z', size: 34, remainingDays: remaining[1] },
    { id: 't-3', originalPath: 'notes/c d.md', deletedAt: '2026-01-04T00:00:00.000Z', size: 56, remainingDays: remaining[2] },
  ];
}

function trashListing(items: readonly TrashItem[] = trashItems()): Response {
  return json(200, { retention: 'days', retentionDays: 30, items });
}

function restoredId(call: FetchCall): string | undefined {
  const match = RESTORE_PATH.exec(call.url.pathname);
  return match?.[1] === undefined ? undefined : decodeURIComponent(match[1]);
}

function isListing(call: FetchCall): boolean {
  return call.method === 'GET' && call.url.pathname === '/api/files';
}

function isDelete(call: FetchCall): boolean {
  return call.method === 'DELETE' && call.url.pathname === '/api/files';
}

function isTrashList(call: FetchCall): boolean {
  return call.method === 'GET' && call.url.pathname === '/api/trash';
}

function isRestore(call: FetchCall): boolean {
  return call.method === 'POST' && RESTORE_PATH.test(call.url.pathname);
}

/** The answer of a server on which every operation succeeds. */
function success(call: FetchCall): Response {
  const requested = call.url.searchParams.get('path') ?? '';
  if (isListing(call)) return listing(requested);
  if (isDelete(call)) return json(200, { id: 't-9', originalPath: requested, deletedAt: DELETED_AT, size: 12 });
  if (isTrashList(call)) return trashListing();
  if (isRestore(call)) {
    const id = restoredId(call) ?? '';
    const item = trashItems().find((candidate) => candidate.id === id);
    return json(200, { id, originalPath: item?.originalPath ?? 'docs/a.txt', deletedAt: DELETED_AT, size: item?.size ?? 12 });
  }
  throw new Error(`unexpected request: ${call.method} ${call.input}`);
}

/** A fetch that records every call; by default every operation succeeds. */
function fakeFetch(responder: Responder = success): FakeFetch {
  const calls: FetchCall[] = [];
  const fetch: FetchLike = (input, init) => {
    const index = calls.length;
    const call: FetchCall = {
      input,
      init,
      method: (init?.method ?? 'GET').toUpperCase(),
      url: new URL(input, 'http://base.test'),
    };
    calls.push(call);
    try {
      return Promise.resolve(responder(call, index));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return { fetch, calls };
}

/** Answers `answer()` where `when` holds, and succeeds for the rest. */
function except(when: (call: FetchCall) => boolean, answer: (call: FetchCall) => Answer): Responder {
  return (call) => (when(call) ? answer(call) : success(call));
}

function makeClient(fake: FakeFetch, baseUrl = BASE_URL): FilettoClient {
  return createFilettoClient({ baseUrl, fetch: fake.fetch });
}

/** A file browser that has already listed `docs` (one recorded call). */
async function browserAtDocs(fake: FakeFetch): Promise<FileBrowser> {
  const browser = makeClient(fake).createFileBrowser();
  await browser.navigate('docs');
  expect(browser.getState().entries.map((entry) => entry.path)).toEqual(['docs/a.txt', 'docs/b.txt', 'docs/sub']);
  return browser;
}

/** A trash that has already loaded the three items (one recorded call). */
async function loadedTrash(fake: FakeFetch): Promise<Trash> {
  const trash = makeClient(fake).createTrash();
  await trash.load();
  expect(trash.getState().items.map((item) => item.id)).toEqual(['t-1', 't-2', 't-3']);
  return trash;
}

function entryPaths(browser: FileBrowser): string[] {
  return browser.getState().entries.map((entry) => entry.path);
}

function itemIds(trash: Trash): string[] {
  return trash.getState().items.map((item) => item.id);
}

function pick(item: TrashItem): TrashItem {
  return {
    id: item.id,
    originalPath: item.originalPath,
    deletedAt: item.deletedAt,
    size: item.size,
    remainingDays: item.remainingDays,
  };
}

/** The names of the members of `target` (own and inherited, Object.prototype excluded) that are functions. */
function functionMembers(target: object): string[] {
  const names = new Set<string>();
  for (let current: object | null = target; current !== null && current !== Object.prototype; current = Object.getPrototypeOf(current) as object | null) {
    for (const name of Object.getOwnPropertyNames(current)) {
      if (name === 'constructor') continue;
      if (typeof (target as Record<string, unknown>)[name] === 'function') names.add(name);
    }
  }
  return [...names].sort();
}

function forbiddenMembers(target: object): string[] {
  return functionMembers(target).filter((name) =>
    FORBIDDEN_MEMBER_WORDS.some((word) => name.toLowerCase().includes(word.toLowerCase())),
  );
}

/** "METHOD /path" of a recorded call; the id of a trash item reads as `{id}`. */
function route(call: FetchCall): string {
  const pathname = call.url.pathname.replace(/^\/api\/trash\/[^/]+(\/.*)?$/, '/api/trash/{id}$1');
  return `${call.method} ${pathname}`;
}

/** All `.ts` files below packages/core/src except api-types.ts (relative path, '/' separated). */
function coreSources(): Array<{ file: string; code: string }> {
  const found: Array<{ file: string; code: string }> = [];
  function walk(directory: string, prefix: string): void {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
      const absolute = path.join(directory, dirent.name);
      if (dirent.isDirectory()) {
        walk(absolute, relative);
      } else if (dirent.name.endsWith('.ts') && relative !== 'api-types.ts') {
        found.push({ file: relative, code: stripComments(fs.readFileSync(absolute, 'utf8')) });
      }
    }
  }
  walk(CORE_SRC, '');
  return found;
}

/** Removes block comments, then everything from `//` to the end of each line. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ''))
    .split('\n')
    .map((line) => {
      const index = line.indexOf('//');
      return index === -1 ? line : line.slice(0, index);
    })
    .join('\n');
}

function offendingLines(code: string, pattern: RegExp): string[] {
  return code
    .split('\n')
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => pattern.test(line))
    .map(({ line, number }) => `${number}: ${line.trim()}`);
}

describe('見た目を持たないコアの削除とゴミ箱(FileBrowser.remove・createTrash)', () => {
  describe('削除(FileBrowser.remove)', () => {
    describe('[1] remove の要求', () => {
      it("F-004/AC-6 remove('docs/a.txt') は fetch を 1 回呼び、URL は <baseUrl>/api/files?path=docs%2Fa.txt で、メソッドは DELETE", async () => {
        const fake = fakeFetch();
        const browser = await browserAtDocs(fake);
        expect(fake.calls).toHaveLength(1);

        await browser.remove('docs/a.txt');

        expect(fake.calls).toHaveLength(2);
        const call = at(fake.calls, 1);
        expect(call.input).toBe(`${BASE_URL}/api/files?path=docs%2Fa.txt`);
        expect(new URL(call.input).searchParams.getAll('path')).toEqual(['docs/a.txt']);
        expect(call.init?.method).toBe('DELETE');
      });
    });

    describe('[2] 成功の後', () => {
      it('F-004/AC-6 200 を受けた後、entries からそのファイルが外れ、ほかは同じ順序で残り、error は null で、Promise は解決する', async () => {
        const fake = fakeFetch();
        const browser = await browserAtDocs(fake);

        await expect(browser.remove('docs/a.txt')).resolves.toBeUndefined();

        expect(entryPaths(browser)).toEqual(['docs/b.txt', 'docs/sub']);
        expect(browser.getState().error).toBeNull();
      });

      it('F-004/AC-6 並びの途中のファイルを削除しても、ほかのエントリの順序は変わらない', async () => {
        const fake = fakeFetch();
        const browser = await browserAtDocs(fake);

        await browser.remove('docs/b.txt');

        expect(entryPaths(browser)).toEqual(['docs/a.txt', 'docs/sub']);
        expect(browser.getState().error).toBeNull();
      });
    });

    describe('[3] 成功の応答を受けるまでは外さない', () => {
      it('F-004/AC-6 fetch が保留の間は entries にそのファイルが在り loading は true。解決した後に外れ loading は false', async () => {
        const gate = deferred<Response>();
        const fake = fakeFetch(except(isDelete, () => gate.promise));
        const browser = await browserAtDocs(fake);

        const pending = browser.remove('docs/a.txt');
        await settle();

        expect(fake.calls).toHaveLength(2);
        expect(entryPaths(browser)).toContain('docs/a.txt');
        expect(browser.getState().loading).toBe(true);

        gate.resolve(json(200, { id: 't-9', originalPath: 'docs/a.txt', deletedAt: DELETED_AT, size: 12 }));
        await pending;

        expect(entryPaths(browser)).not.toContain('docs/a.txt');
        expect(browser.getState().loading).toBe(false);
      });
    });

    describe('[4] 選択', () => {
      it('F-004/AC-6 削除したファイルが選ばれていたとき、成功の後 selectedPath は null', async () => {
        const fake = fakeFetch();
        const browser = await browserAtDocs(fake);
        browser.select('docs/a.txt');
        expect(browser.getState().selectedPath).toBe('docs/a.txt');

        await browser.remove('docs/a.txt');

        expect(entryPaths(browser)).not.toContain('docs/a.txt');
        expect(browser.getState().selectedPath).toBeNull();
      });

      it('F-004/AC-6 別のファイルが選ばれていたとき、成功の後も選択は変わらない', async () => {
        const fake = fakeFetch();
        const browser = await browserAtDocs(fake);
        browser.select('docs/b.txt');

        await browser.remove('docs/a.txt');

        expect(entryPaths(browser)).not.toContain('docs/a.txt');
        expect(browser.getState().selectedPath).toBe('docs/b.txt');
      });
    });

    describe('[5] 誤り', () => {
      it.each<[string, () => Answer, string]>([
        ['404(not-found)', () => failure(404, 'not-found'), 'not-found'],
        ['400(not-a-file)', () => failure(400, 'not-a-file'), 'not-a-file'],
        ['503(trash-unavailable)', () => failure(503, 'trash-unavailable'), 'trash-unavailable'],
        ['接続の失敗', refused, 'network'],
        ['404 だが本文に error.code が無い', () => json(404, { error: { message: 'zzq' } }), 'invalid-response'],
        ['502 だが本文が JSON でない', () => text(502, 'Bad Gateway'), 'invalid-response'],
      ])('F-004/AC-6 %s のとき、remove は解決し、error に code が入り、entries は変わらない', async (_label, respond, code) => {
        const fake = fakeFetch(except(isDelete, respond));
        const browser = await browserAtDocs(fake);

        await expect(browser.remove('docs/a.txt')).resolves.toBeUndefined();

        expect(fake.calls).toHaveLength(2);
        expect(browser.getState().error?.code).toBe(code);
        expect(browser.getState().entries).toEqual(entriesFor('docs'));
      });
    });

    describe('[6] 一覧に無いパス', () => {
      it('F-004/AC-6 一覧に無いパスを remove しても REST API を呼び、成功したら entries は変わらない', async () => {
        const fake = fakeFetch();
        const browser = await browserAtDocs(fake);

        await expect(browser.remove('other/zzq.txt')).resolves.toBeUndefined();

        expect(fake.calls).toHaveLength(2);
        const call = at(fake.calls, 1);
        expect(call.init?.method).toBe('DELETE');
        expect(call.url.pathname).toBe('/api/files');
        expect(call.url.searchParams.getAll('path')).toEqual(['other/zzq.txt']);
        expect(browser.getState().entries).toEqual(entriesFor('docs'));
      });
    });

    describe('[7] 購読', () => {
      it('F-004/AC-6 購読者は、削除の開始(loading: true)と完了で呼ばれる', async () => {
        const gate = deferred<Response>();
        const fake = fakeFetch(except(isDelete, () => gate.promise));
        const browser = await browserAtDocs(fake);
        const seen: FileBrowserState[] = [];
        browser.subscribe((state) => {
          seen.push(state);
        });

        const pending = browser.remove('docs/a.txt');
        await settle();

        expect(seen.length).toBeGreaterThan(0);
        expect(last(seen).loading).toBe(true);
        const started = seen.length;

        gate.resolve(json(200, { id: 't-9', originalPath: 'docs/a.txt', deletedAt: DELETED_AT, size: 12 }));
        await pending;

        expect(seen.length).toBeGreaterThan(started);
        expect(last(seen).loading).toBe(false);
        expect(last(seen).entries.map((entry) => entry.path)).toEqual(['docs/b.txt', 'docs/sub']);
        expect(Object.is(last(seen), browser.getState())).toBe(true);
      });
    });

    describe('[8] getRemoveProps', () => {
      it("F-004/AC-6 getRemoveProps(entry) は type: 'button'・disabled・aria-disabled(disabled と同じ値)・onClick(関数)を持つ", async () => {
        const fake = fakeFetch();
        const browser = await browserAtDocs(fake);

        const props = browser.getRemoveProps(at(browser.getState().entries, 0));

        expect(props.type).toBe('button');
        expect(typeof props.disabled).toBe('boolean');
        expect(props['aria-disabled']).toBe(props.disabled);
        expect(typeof props.onClick).toBe('function');
      });

      it('F-004/AC-6 読み込み中は disabled と aria-disabled が true', async () => {
        const gate = deferred<Response>();
        const fake = fakeFetch(except(isDelete, () => gate.promise));
        const browser = await browserAtDocs(fake);
        const other = at(browser.getState().entries, 1);

        const pending = browser.remove('docs/a.txt');
        await settle();
        expect(browser.getState().loading).toBe(true);

        const props = browser.getRemoveProps(other);
        expect(props.disabled).toBe(true);
        expect(props['aria-disabled']).toBe(true);

        gate.resolve(json(200, { id: 't-9', originalPath: 'docs/a.txt', deletedAt: DELETED_AT, size: 12 }));
        await pending;
      });

      it('F-004/AC-6 onClick() はそのエントリの remove を始める(fetch が DELETE で呼ばれる)', async () => {
        const fake = fakeFetch();
        const browser = await browserAtDocs(fake);
        const entry = at(browser.getState().entries, 1);
        expect(entry.path).toBe('docs/b.txt');

        browser.getRemoveProps(entry).onClick();
        await settle();

        expect(fake.calls).toHaveLength(2);
        const call = at(fake.calls, 1);
        expect(call.init?.method).toBe('DELETE');
        expect(call.url.pathname).toBe('/api/files');
        expect(call.url.searchParams.getAll('path')).toEqual(['docs/b.txt']);
      });
    });
  });

  describe('ゴミ箱(client.createTrash)', () => {
    describe('[9] 作った直後', () => {
      it('F-004/AC-7 作った直後の状態は、空の一覧・retention と retentionDays が null・読み込み中でない・誤りなしで、fetch をまだ呼んでいない', async () => {
        const fake = fakeFetch();

        const trash = makeClient(fake).createTrash();
        await settle();

        expect(trash.getState()).toEqual({
          items: [],
          retention: null,
          retentionDays: null,
          loading: false,
          error: null,
          errorItemId: null,
        });
        expect(fake.calls).toHaveLength(0);
      });
    });

    describe('[10] load', () => {
      it('F-004/AC-7 load() は fetch を <baseUrl>/api/trash、GET で 1 回呼ぶ', async () => {
        const fake = fakeFetch();
        const trash = makeClient(fake).createTrash();

        await trash.load();

        expect(fake.calls).toHaveLength(1);
        const call = at(fake.calls, 0);
        expect(call.input).toBe(`${BASE_URL}/api/trash`);
        expect(call.init === undefined || call.init.method === undefined || call.init.method === 'GET').toBe(true);
      });

      it('F-004/AC-7 成功の後、items は応答の項目(id・originalPath・deletedAt・size・remainingDays)で、retention と retentionDays は応答の値、loading は false、error は null', async () => {
        const items = trashItems();
        const fake = fakeFetch(() => json(200, { retention: 'days', retentionDays: 45, items }));
        const trash = makeClient(fake).createTrash();

        await expect(trash.load()).resolves.toBeUndefined();

        const state = trash.getState();
        expect(state.items.map(pick)).toEqual(items);
        expect(state.items.map((item) => item.originalPath)).toEqual(['docs/a.txt', 'docs/b.txt', 'notes/c d.md']);
        expect(state.items.map((item) => item.remainingDays)).toEqual([29, 3, 30]);
        expect(state.retention).toBe('days');
        expect(state.retentionDays).toBe(45);
        expect(state.loading).toBe(false);
        expect(state.error).toBeNull();
      });
    });

    describe('[11] 無期限', () => {
      it("F-004/AC-7 保持期間が無期限の応答のとき、retention は 'unlimited' で、各項目の remainingDays は null のまま", async () => {
        const items = trashItems([null, null, null]);
        const fake = fakeFetch(() => json(200, { retention: 'unlimited', retentionDays: null, items }));
        const trash = makeClient(fake).createTrash();

        await trash.load();

        const state = trash.getState();
        expect(state.error).toBeNull();
        expect(state.retention).toBe('unlimited');
        expect(state.items).toHaveLength(3);
        for (const item of state.items) {
          expect(item.remainingDays).toBeNull();
        }
        expect(state.items.map((item) => item.originalPath)).toEqual(['docs/a.txt', 'docs/b.txt', 'notes/c d.md']);
      });
    });

    describe('[12] load の誤り', () => {
      const cases: Array<[string, () => Answer, string]> = [
        ['503(trash-unavailable)', () => failure(503, 'trash-unavailable'), 'trash-unavailable'],
        ['接続の失敗', refused, 'network'],
        ['200 だが items が配列でない', () => json(200, { retention: 'days', retentionDays: 30, items: 'zzq' }), 'invalid-response'],
        ['200 だが本文が JSON でない', () => text(200, '<html>not json</html>'), 'invalid-response'],
      ];

      it.each(cases)('F-004/AC-7 %s のとき、load は解決し、error に code が入り、items は直前の値(読み込み済みの一覧)のまま', async (_label, respond, code) => {
        const fake = fakeFetch((call, index) => (index === 0 ? success(call) : respond()));
        const trash = await loadedTrash(fake);

        await expect(trash.load()).resolves.toBeUndefined();

        expect(fake.calls).toHaveLength(2);
        expect(trash.getState().error?.code).toBe(code);
        expect(trash.getState().items.map(pick)).toEqual(trashItems());
      });

      it.each(cases)('F-004/AC-7 最初の load が %s のとき、load は解決し、error に code が入り、items は空のまま', async (_label, respond, code) => {
        const fake = fakeFetch(() => respond());
        const trash = makeClient(fake).createTrash();

        await expect(trash.load()).resolves.toBeUndefined();

        expect(trash.getState().error?.code).toBe(code);
        expect(trash.getState().items).toEqual([]);
      });
    });

    describe('[13] restore の要求', () => {
      it('F-004/AC-8 restore(id) は fetch を <baseUrl>/api/trash/<id>/restore、POST で 1 回呼ぶ', async () => {
        const fake = fakeFetch();
        const trash = await loadedTrash(fake);

        await trash.restore('t-2');

        expect(fake.calls).toHaveLength(2);
        const call = at(fake.calls, 1);
        expect(call.input).toBe(`${BASE_URL}/api/trash/t-2/restore`);
        expect(call.init?.method).toBe('POST');
      });

      it('F-004/AC-8 id は URL エンコードされ、パスの区切りを増やさず、読み戻すと元の文字列になる', async () => {
        const id = 'zz q/1?x#y&z';
        const items: TrashItem[] = [{ id, originalPath: 'docs/a.txt', deletedAt: DELETED_AT, size: 12, remainingDays: 29 }];
        const fake = fakeFetch(except(isTrashList, () => trashListing(items)));
        const trash = makeClient(fake).createTrash();
        await trash.load();

        await trash.restore(id);

        expect(fake.calls).toHaveLength(2);
        const call = at(fake.calls, 1);
        expect(call.init?.method).toBe('POST');
        const url = new URL(call.input);
        expect(url.origin).toBe(BASE_URL);
        expect(url.search).toBe('');
        expect(url.hash).toBe('');
        const segments = url.pathname.split('/');
        expect(segments).toHaveLength(5);
        expect(segments.slice(0, 3)).toEqual(['', 'api', 'trash']);
        expect(at(segments, 4)).toBe('restore');
        expect(decodeURIComponent(at(segments, 3))).toBe(id);
      });
    });

    describe('[14] restore の成功', () => {
      it('F-004/AC-8 200 を受けた後、items からその項目が外れ、ほかは同じ順序で残り、error と errorItemId は null', async () => {
        const fake = fakeFetch();
        const trash = await loadedTrash(fake);

        await expect(trash.restore('t-2')).resolves.toBeUndefined();

        expect(itemIds(trash)).toEqual(['t-1', 't-3']);
        expect(trash.getState().error).toBeNull();
        expect(trash.getState().errorItemId).toBeNull();
      });

      it('F-004/AC-8 成功の応答を受けるまでは外さない(保留の間は項目が在り loading は true。解決した後に外れる)', async () => {
        const gate = deferred<Response>();
        const fake = fakeFetch(except(isRestore, () => gate.promise));
        const trash = await loadedTrash(fake);

        const pending = trash.restore('t-1');
        await settle();

        expect(fake.calls).toHaveLength(2);
        expect(itemIds(trash)).toEqual(['t-1', 't-2', 't-3']);
        expect(trash.getState().loading).toBe(true);

        gate.resolve(json(200, { id: 't-1', originalPath: 'docs/a.txt', deletedAt: DELETED_AT, size: 12 }));
        await pending;

        expect(itemIds(trash)).toEqual(['t-2', 't-3']);
      });
    });

    describe('[15] 同名の衝突(409)', () => {
      it("F-004/AC-9 409 のとき、restore は解決し、error は { code: 'conflict' }(キーは code だけ)、errorItemId はその id で、項目は items に残る", async () => {
        const fake = fakeFetch(except(isRestore, () => conflict('docs/b.txt')));
        const trash = await loadedTrash(fake);

        await expect(trash.restore('t-2')).resolves.toBeUndefined();

        const state = trash.getState();
        expect(state.error).toEqual({ code: 'conflict' });
        expect(Object.keys(state.error ?? {})).toEqual(['code']);
        expect(state.errorItemId).toBe('t-2');
        expect(itemIds(trash)).toEqual(['t-1', 't-2', 't-3']);
      });
    });

    describe('[16] 409 の後', () => {
      it('F-004/AC-9 409 の後、もう一度 restore して成功すると、項目が外れ、error と errorItemId は null に戻る', async () => {
        let restores = 0;
        const fake = fakeFetch(
          except(isRestore, (call) => {
            restores += 1;
            return restores === 1 ? conflict('docs/b.txt') : success(call);
          }),
        );
        const trash = await loadedTrash(fake);
        await trash.restore('t-2');
        expect(trash.getState().error?.code).toBe('conflict');
        expect(trash.getState().errorItemId).toBe('t-2');

        await trash.restore('t-2');

        expect(restores).toBe(2);
        expect(itemIds(trash)).toEqual(['t-1', 't-3']);
        expect(trash.getState().error).toBeNull();
        expect(trash.getState().errorItemId).toBeNull();
      });

      it('F-004/AC-9 409 の後、load() が成功すると、error と errorItemId は null に戻る', async () => {
        const fake = fakeFetch(except(isRestore, () => conflict('docs/b.txt')));
        const trash = await loadedTrash(fake);
        await trash.restore('t-2');
        expect(trash.getState().error?.code).toBe('conflict');
        expect(trash.getState().errorItemId).toBe('t-2');

        await trash.load();

        expect(trash.getState().error).toBeNull();
        expect(trash.getState().errorItemId).toBeNull();
      });
    });

    describe('[17] restore のそのほかの誤り', () => {
      it.each<[string, () => Answer, string]>([
        ['404(not-found)', () => failure(404, 'not-found'), 'not-found'],
        ['503(trash-unavailable)', () => failure(503, 'trash-unavailable'), 'trash-unavailable'],
        ['接続の失敗', refused, 'network'],
      ])('F-004/AC-8 %s のとき、restore は解決し、error に code が入り、errorItemId はその id で、項目は items に残る', async (_label, respond, code) => {
        const fake = fakeFetch(except(isRestore, respond));
        const trash = await loadedTrash(fake);

        await expect(trash.restore('t-3')).resolves.toBeUndefined();

        expect(fake.calls).toHaveLength(2);
        expect(trash.getState().error?.code).toBe(code);
        expect(trash.getState().errorItemId).toBe('t-3');
        expect(itemIds(trash)).toEqual(['t-1', 't-2', 't-3']);
      });
    });

    describe('[18] getRestoreProps', () => {
      it("F-004/AC-8 getRestoreProps(item) は type: 'button'・disabled・aria-disabled(disabled と同じ値)・onClick(関数)を持つ", async () => {
        const fake = fakeFetch();
        const trash = await loadedTrash(fake);

        const props = trash.getRestoreProps(at(trash.getState().items, 0));

        expect(props.type).toBe('button');
        expect(typeof props.disabled).toBe('boolean');
        expect(props['aria-disabled']).toBe(props.disabled);
        expect(typeof props.onClick).toBe('function');
      });

      it('F-004/AC-8 読み込み中は disabled と aria-disabled が true', async () => {
        const gate = deferred<Response>();
        const fake = fakeFetch(except(isRestore, () => gate.promise));
        const trash = await loadedTrash(fake);
        const other = at(trash.getState().items, 1);

        const pending = trash.restore('t-1');
        await settle();
        expect(trash.getState().loading).toBe(true);

        const props = trash.getRestoreProps(other);
        expect(props.disabled).toBe(true);
        expect(props['aria-disabled']).toBe(true);

        gate.resolve(json(200, { id: 't-1', originalPath: 'docs/a.txt', deletedAt: DELETED_AT, size: 12 }));
        await pending;
      });

      it('F-004/AC-8 onClick() はその項目の restore を始める(fetch が POST で <id>/restore へ呼ばれる)', async () => {
        const fake = fakeFetch();
        const trash = await loadedTrash(fake);
        const item = at(trash.getState().items, 1);
        expect(item.id).toBe('t-2');

        trash.getRestoreProps(item).onClick();
        await settle();

        expect(fake.calls).toHaveLength(2);
        const call = at(fake.calls, 1);
        expect(call.init?.method).toBe('POST');
        expect(call.url.pathname).toBe('/api/trash/t-2/restore');
      });
    });

    describe('[19] 購読・状態の参照・独立', () => {
      it('F-004/AC-7 F-004/AC-8 listener は、状態が変わるたびに、getState() と同じ参照の新しい状態を引数に呼ばれる', async () => {
        const fake = fakeFetch();
        const trash = makeClient(fake).createTrash();
        const initial = trash.getState();
        const seen: TrashState[] = [];
        const sameAsGetState: boolean[] = [];
        trash.subscribe((state) => {
          seen.push(state);
          sameAsGetState.push(Object.is(state, trash.getState()));
        });

        await trash.load();
        const afterLoad = seen.length;
        await trash.restore('t-1');

        expect(afterLoad).toBeGreaterThan(0);
        expect(seen.length).toBeGreaterThan(afterLoad);
        expect(sameAsGetState.every((same) => same)).toBe(true);
        expect(Object.is(at(seen, 0), initial)).toBe(false);
        expect(Object.is(last(seen), trash.getState())).toBe(true);
      });

      it('F-004/AC-7 取得の間は購読者が loading: true で呼ばれ、解決すると loading: false で呼ばれる', async () => {
        const gate = deferred<Response>();
        const fake = fakeFetch(() => gate.promise);
        const trash = makeClient(fake).createTrash();
        const seen: TrashState[] = [];
        trash.subscribe((state) => {
          seen.push(state);
        });

        const pending = trash.load();
        await settle();

        expect(seen.length).toBeGreaterThan(0);
        expect(last(seen).loading).toBe(true);
        expect(trash.getState().loading).toBe(true);
        const started = seen.length;

        gate.resolve(trashListing());
        await pending;

        expect(seen.length).toBeGreaterThan(started);
        expect(last(seen).loading).toBe(false);
      });

      it('F-004/AC-7 F-004/AC-8 subscribe の戻り値の関数を呼ぶと、以後は呼ばれない', async () => {
        const fake = fakeFetch();
        const trash = makeClient(fake).createTrash();
        let count = 0;
        const unsubscribe = trash.subscribe(() => {
          count += 1;
        });
        await trash.load();
        const before = count;
        expect(before).toBeGreaterThan(0);

        unsubscribe();
        await trash.restore('t-1');
        await trash.load();
        await settle();

        expect(count).toBe(before);
      });

      it('F-004/AC-7 F-004/AC-8 片方の listener が例外を投げても、もう片方は呼ばれ、load と restore の Promise は解決する', async () => {
        const fake = fakeFetch();
        const trash = makeClient(fake).createTrash();
        const before: TrashState[] = [];
        const after: TrashState[] = [];
        trash.subscribe((state) => {
          before.push(state);
        });
        trash.subscribe(() => {
          throw new Error('the listener is broken (zzq)');
        });
        trash.subscribe((state) => {
          after.push(state);
        });

        await expect(trash.load()).resolves.toBeUndefined();
        await expect(trash.restore('t-1')).resolves.toBeUndefined();

        expect(before.length).toBeGreaterThan(0);
        expect(after.length).toBe(before.length);
        expect(Object.is(last(after), trash.getState())).toBe(true);
        expect(itemIds(trash)).toEqual(['t-2', 't-3']);
      });

      it('F-004/AC-7 F-004/AC-8 状態が変わらない間、getState() は同じ参照を返し、変わると別の参照になる', async () => {
        const fake = fakeFetch();
        const trash = makeClient(fake).createTrash();
        const initial = trash.getState();

        expect(Object.is(trash.getState(), initial)).toBe(true);

        await trash.load();
        const loaded = trash.getState();

        expect(Object.is(loaded, initial)).toBe(false);
        expect(Object.is(trash.getState(), loaded)).toBe(true);

        await trash.restore('t-1');

        expect(Object.is(trash.getState(), loaded)).toBe(false);
        expect(Object.is(trash.getState(), trash.getState())).toBe(true);
      });

      it('F-004/AC-7 F-004/AC-8 同じ client から作った 2 つのゴミ箱は、状態と購読が独立している', async () => {
        const fake = fakeFetch();
        const client = makeClient(fake);
        const one = client.createTrash();
        const other = client.createTrash();
        const otherBefore = other.getState();
        let oneNotified = 0;
        let otherNotified = 0;
        one.subscribe(() => {
          oneNotified += 1;
        });
        other.subscribe(() => {
          otherNotified += 1;
        });

        await one.load();
        await one.restore('t-1');
        await settle();

        expect(itemIds(one)).toEqual(['t-2', 't-3']);
        expect(oneNotified).toBeGreaterThan(0);
        expect(otherNotified).toBe(0);
        expect(Object.is(other.getState(), otherBefore)).toBe(true);
        expect(other.getState().items).toEqual([]);

        const oneNotifiedBefore = oneNotified;
        const oneBefore = one.getState();
        await other.load();
        await settle();

        expect(itemIds(other)).toEqual(['t-1', 't-2', 't-3']);
        expect(otherNotified).toBeGreaterThan(0);
        expect(oneNotified).toBe(oneNotifiedBefore);
        expect(Object.is(one.getState(), oneBefore)).toBe(true);
      });
    });
  });

  describe('公開しない操作', () => {
    describe('[20] メンバーの名前', () => {
      it('F-004/AC-11 createFileBrowser() の返すオブジェクトの関数のメンバーに、物理削除・通知を表す名前が無い', () => {
        const browser = makeClient(fakeFetch()).createFileBrowser();

        // The enumeration sees the members: the added operation is among them.
        expect(functionMembers(browser)).toContain('remove');
        expect(forbiddenMembers(browser)).toEqual([]);
      });

      it('F-004/AC-11 createTrash() の返すオブジェクトの関数のメンバーに、物理削除・通知を表す名前が無い', () => {
        const trash = makeClient(fakeFetch()).createTrash();

        expect(functionMembers(trash)).toContain('restore');
        expect(forbiddenMembers(trash)).toEqual([]);
      });

      it('F-004/AC-11 client の関数のメンバーに、物理削除・通知を表す名前が無い', () => {
        const client = makeClient(fakeFetch());

        expect(functionMembers(client)).toContain('createTrash');
        expect(forbiddenMembers(client)).toEqual([]);
      });
    });

    describe('[21] コアが呼ぶ REST の経路', () => {
      it('F-004/AC-11 navigate・remove・load・restore を 1 回ずつ呼んだときの「メソッドとパス」の集合は契約の 4 つに等しく、DELETE で呼ぶのは /api/files だけ', async () => {
        const fake = fakeFetch();
        const client = makeClient(fake);
        const browser = client.createFileBrowser();
        const trash = client.createTrash();

        await browser.navigate('docs');
        await browser.remove('docs/a.txt');
        await trash.load();
        await trash.restore('t-1');
        await settle();

        const routes = [...new Set(fake.calls.map(route))].sort();
        expect(routes).toEqual(
          ['DELETE /api/files', 'GET /api/files', 'GET /api/trash', 'POST /api/trash/{id}/restore'].sort(),
        );
        const deletes = fake.calls.filter((call) => call.method === 'DELETE');
        expect(deletes.length).toBeGreaterThan(0);
        for (const call of deletes) {
          expect(call.url.pathname).toBe('/api/files');
        }
      });
    });

    describe('[22] 通知を待つ・定期に問い合わせる仕組みを持たない(ソース)', () => {
      it('F-004/AC-11 packages/core/src の .ts(api-types.ts を除く)は、コメントを除くと EventSource・WebSocket・Notification・setInterval という識別子を含まない', () => {
        const sources = coreSources();
        expect(sources.map((source) => source.file)).toContain('index.ts');

        for (const source of sources) {
          expect(
            offendingLines(source.code, /\b(EventSource|WebSocket|Notification|setInterval)\b/),
            source.file,
          ).toEqual([]);
        }
      });
    });
  });

  describe('実物のサーバーへつなぐ', () => {
    const RETENTION_DAYS = 30;
    const A_CONTENT = 'content of docs/a.txt \u2014 zzq-f4t4\n';
    const OTHER_CONTENT = 'another file put at the same path\n';

    let tempRoot: string;
    let sourceDir: string;
    let running: Running | undefined;

    function sourceFile(relativePath: string): string {
      return path.join(sourceDir, ...relativePath.split('/'));
    }

    async function connect(): Promise<FilettoClient> {
      const chunks: string[] = [];
      const result = await start({
        env: {
          FILETTO_SOURCE_PATH: sourceDir,
          FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
          FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
          FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
        },
        stderr: {
          write(chunk: string): unknown {
            chunks.push(chunk);
            return true;
          },
        },
        listen: false,
        ingestion: false,
        // Records nothing and never fires.
        timers: {
          setInterval: (): unknown => ({}),
          clearInterval: (): void => {},
        },
        defaultsPath: path.join(tempRoot, 'defaults.json'),
      });
      if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${chunks.join('')}`);
      const server = result.running;
      running = server;
      const fetch: FetchLike = async (input, init) => await server.handle(new Request(input, init));
      return createFilettoClient({ baseUrl: 'http://localhost', fetch });
    }

    beforeEach(() => {
      tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-core-trash-')));
      sourceDir = path.join(tempRoot, 'source');
      fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
      fs.mkdirSync(path.join(tempRoot, 'lore'));
      fs.mkdirSync(path.join(tempRoot, 'trash'));
      fs.writeFileSync(sourceFile('docs/a.txt'), A_CONTENT);
      fs.writeFileSync(
        path.join(tempRoot, 'defaults.json'),
        JSON.stringify({
          FILETTO_TRASH_RETENTION_DAYS: String(RETENTION_DAYS),
          FILETTO_TRASH_SWEEP_INTERVAL_MINUTES: '60',
          FILETTO_VERIFY_INTERVAL_MINUTES: '1440',
          FILETTO_CHUNK_CHARACTERS: '400',
          FILETTO_CHUNK_OVERLAP_CHARACTERS: '100',
          FILETTO_EXTRACT_CONCURRENCY: '1',
          FILETTO_EXTRACT_TIMEOUT_SECONDS: '300',
          FILETTO_SCAN_INTERVAL_SECONDS: '60',
          FILETTO_SEARCH_WEIGHTS: '3:7',
        }),
      );
      running = undefined;
    });

    afterEach(async () => {
      try {
        await running?.close();
      } catch {
        // cleanup only
      }
      running = undefined;
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }, SERVER_TIMEOUT_MS);

    it(
      '[23] F-004/AC-6 F-004/AC-7 F-004/AC-8 削除で原本から無くなり entries から外れ、ゴミ箱の一覧に削除前のパスと残日数つきで 1 件出て、復元で原本に戻り一覧が空になる',
      async () => {
        const client = await connect();
        const browser = client.createFileBrowser();
        await browser.navigate('docs');
        expect(browser.getState().error).toBeNull();
        expect(entryPaths(browser)).toContain('docs/a.txt');

        await browser.remove('docs/a.txt');

        expect(browser.getState().error).toBeNull();
        expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
        expect(entryPaths(browser)).not.toContain('docs/a.txt');

        const trash = client.createTrash();
        await trash.load();

        expect(trash.getState().error).toBeNull();
        expect(trash.getState().items).toHaveLength(1);
        const item = at(trash.getState().items, 0);
        expect(item.originalPath).toBe('docs/a.txt');
        expect(item.remainingDays).toBe(RETENTION_DAYS);

        await trash.restore(item.id);

        expect(trash.getState().error).toBeNull();
        expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
        expect(trash.getState().items).toEqual([]);
      },
      SERVER_TIMEOUT_MS,
    );

    it(
      "[24] F-004/AC-9 削除の後、同じパスへ別のファイルを置いてから復元すると、error は { code: 'conflict' } で、項目は残り、原本のファイルは上書きされない",
      async () => {
        const client = await connect();
        const browser = client.createFileBrowser();
        await browser.navigate('docs');
        await browser.remove('docs/a.txt');
        expect(browser.getState().error).toBeNull();
        expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
        const trash = client.createTrash();
        await trash.load();
        expect(trash.getState().items).toHaveLength(1);
        const item = at(trash.getState().items, 0);
        fs.writeFileSync(sourceFile('docs/a.txt'), OTHER_CONTENT);

        await expect(trash.restore(item.id)).resolves.toBeUndefined();

        expect(trash.getState().error).toEqual({ code: 'conflict' });
        expect(trash.getState().items.map((candidate) => candidate.id)).toEqual([item.id]);
        expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(OTHER_CONTENT);
      },
      SERVER_TIMEOUT_MS,
    );
  });
});
