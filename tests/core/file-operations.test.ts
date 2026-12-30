import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope } from 'vue';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type {
  FileOperationItem,
  FileOperationKind,
  FileOperations,
  FileOperationsState,
  FilettoClientOptions,
} from '../../packages/core/src/index.js';
import { useFilettoStore as useReactStore } from '../../packages/react/src/index.js';
import { useFiletto as useVueFiletto } from '../../packages/vue/src/index.js';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;
type Answer = Response | Promise<Response>;

interface FetchCall {
  readonly input: string;
  readonly method: string;
  readonly url: URL;
  readonly contentType: string | null;
  readonly body: unknown;
}

type Responder = (call: FetchCall, index: number) => Answer;

interface FakeFetch {
  readonly fetch: FetchLike;
  readonly calls: FetchCall[];
}

const BASE_URL = 'http://localhost:8787';
const SERVER_TIMEOUT_MS = 60_000;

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
  if (item === undefined) throw new Error(`no item at index ${index} (length ${items.length})`);
  return item;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const failure = (status: number, code: string): Response => json(status, { error: { code, message: `message for ${code}` } });
const refused = (): Promise<Response> => Promise.reject(new TypeError('fetch failed'));

/** The server may answer with another spelling than the requested one. An undo has to use the answered one. */
const placed = (requested: string): string => `placed/${requested}`;
/** The id needs escaping in a URL */
const trashIdOf = (requested: string): string => `id/${requested}?`;

/** The answer of a server on which every operation succeeds. A name without a dot is a folder. */
function success(call: FetchCall): Response {
  const target = call.url.searchParams.get('path') ?? '';
  const sent = typeof call.body === 'string' ? (JSON.parse(call.body) as { path: string; from: string; to: string }) : { path: '', from: '', to: '' };
  const route = `${call.method} ${call.url.pathname}`;
  const trashed = { originalPath: target, deletedAt: '2026-01-02T03:04:05.678Z', size: 1 };
  if (route === 'POST /api/folders') return json(201, { path: placed(sent.path) });
  if (route === 'POST /api/files/content') return json(201, { path: placed(target), size: 1, sha256: '0'.repeat(64) });
  if (route === 'POST /api/files/copy') return json(201, { kind: sent.from.includes('.') ? 'file' : 'directory', from: sent.from, to: placed(sent.to) });
  if (route === 'POST /api/files/move' || route === 'POST /api/folders/move') return json(200, { kind: 'move', from: sent.from, to: placed(sent.to) });
  if (route === 'DELETE /api/files' || route === 'DELETE /api/folders') return json(200, { id: trashIdOf(target), ...trashed });
  if (/^POST \/api\/trash\/[^/]+\/restore$/.test(route)) return json(200, { id: 'restored', ...trashed });
  if (route === 'GET /api/files') return json(200, { path: target, entries: [] });
  if (route === 'GET /api/trash') return json(200, { retention: 'days', retentionDays: 30, items: [] });
  throw new Error(`unexpected request: ${route}`);
}

function fakeFetch(responder: Responder = success): FakeFetch {
  const calls: FetchCall[] = [];
  const fetch = async (input: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }): Promise<Response> => {
    const call: FetchCall = {
      input,
      method: (init?.method ?? 'GET').toUpperCase(),
      url: new URL(input, 'http://base.test'),
      contentType: new Headers(init?.headers).get('content-type'),
      body: init?.body,
    };
    calls.push(call);
    return await responder(call, calls.length - 1);
  };
  return { fetch: fetch as FetchLike, calls };
}

/** Answers the calls with the given numbers (from 0) by `answer`; the others succeed. */
const failingAt = (indexes: readonly number[], answer: () => Answer = () => failure(409, 'conflict')): Responder => (call, index) => (indexes.includes(index) ? answer() : success(call));

const operationsOf = (fake: FakeFetch, baseUrl = BASE_URL): FileOperations => createFilettoClient({ baseUrl, fetch: fake.fetch }).createFileOperations();

/** One request in one line: method, path, and what it points at */
function line(call: FetchCall): string {
  const head = `${call.method} ${call.url.pathname}`;
  if (typeof call.body === 'string') {
    const { path: target, from, to } = JSON.parse(call.body) as Record<string, string>;
    return target === undefined ? `${head} ${from} > ${to}` : `${head} ${target}`;
  }
  const target = call.url.searchParams.get('path');
  return target === null ? head : `${head} ${target}`;
}

const lines = (fake: FakeFetch, from = 0): string[] => fake.calls.slice(from).map(line);
const restoreLine = (requested: string): string => `POST /api/trash/${encodeURIComponent(trashIdOf(requested))}/restore`;
const statuses = (operations: FileOperations): string[] => operations.getState().items.map((item) => `${item.path} ${item.error?.code ?? item.status}`);

function item(target: string, patch: Partial<FileOperationItem> = {}): FileOperationItem {
  return { path: target, to: null, status: 'done', error: null, loaded: 0, size: 0, ...patch };
}

interface Case {
  readonly kind: Exclude<FileOperationKind, 'undo'>;
  readonly run: (operations: FileOperations) => Promise<void>;
  readonly requests: readonly string[];
  readonly items: readonly FileOperationItem[];
  /** The undo of each item, in the order of the items */
  readonly undo: readonly string[];
  /** Where each item is before its undo, in the order of the items */
  readonly undoPaths: readonly string[];
}

/** The operations that take several items. Names have a space, '&' and Japanese. */
const MANY: readonly Case[] = [
  {
    kind: 'upload',
    run: (operations) =>
      operations.upload([
        { path: 'up/1 &.bin', content: new Blob(['one']) },
        { path: 'up/二.bin', content: new Blob(['three']) },
        { path: 'up/3.bin', content: new Blob(['x']) },
      ]),
    requests: ['POST /api/files/content up/1 &.bin', 'POST /api/files/content up/二.bin', 'POST /api/files/content up/3.bin'],
    items: [item('up/1 &.bin', { loaded: 3, size: 3 }), item('up/二.bin', { loaded: 5, size: 5 }), item('up/3.bin', { loaded: 1, size: 1 })],
    undo: ['DELETE /api/files placed/up/1 &.bin', 'DELETE /api/files placed/up/二.bin', 'DELETE /api/files placed/up/3.bin'],
    undoPaths: ['placed/up/1 &.bin', 'placed/up/二.bin', 'placed/up/3.bin'],
  },
  {
    kind: 'copy',
    run: (operations) =>
      operations.copy([
        { from: 'a &.txt', to: 'c/a.txt' },
        { from: '資料', to: 'c/資料' },
        { from: 'b.txt', to: 'c/b.txt' },
      ]),
    requests: ['POST /api/files/copy a &.txt > c/a.txt', 'POST /api/files/copy 資料 > c/資料', 'POST /api/files/copy b.txt > c/b.txt'],
    items: [item('a &.txt', { to: 'c/a.txt' }), item('資料', { to: 'c/資料' }), item('b.txt', { to: 'c/b.txt' })],
    undo: ['DELETE /api/files placed/c/a.txt', 'DELETE /api/folders placed/c/資料', 'DELETE /api/files placed/c/b.txt'],
    undoPaths: ['placed/c/a.txt', 'placed/c/資料', 'placed/c/b.txt'],
  },
  {
    kind: 'move',
    run: (operations) =>
      operations.move([
        { from: 'a &.txt', to: 'm/a.txt', kind: 'file' },
        { from: '資料', to: 'm/資料', kind: 'directory' },
        { from: 'b.txt', to: 'm/b.txt', kind: 'file' },
      ]),
    requests: ['POST /api/files/move a &.txt > m/a.txt', 'POST /api/folders/move 資料 > m/資料', 'POST /api/files/move b.txt > m/b.txt'],
    items: [item('a &.txt', { to: 'm/a.txt' }), item('資料', { to: 'm/資料' }), item('b.txt', { to: 'm/b.txt' })],
    undo: ['POST /api/files/move placed/m/a.txt > a &.txt', 'POST /api/folders/move placed/m/資料 > 資料', 'POST /api/files/move placed/m/b.txt > b.txt'],
    undoPaths: ['placed/m/a.txt', 'placed/m/資料', 'placed/m/b.txt'],
  },
  {
    kind: 'remove',
    run: (operations) =>
      operations.remove([
        { path: 'a &.txt', kind: 'file' },
        { path: '資料', kind: 'directory' },
        { path: 'b.txt', kind: 'file' },
      ]),
    requests: ['DELETE /api/files a &.txt', 'DELETE /api/folders 資料', 'DELETE /api/files b.txt'],
    items: [item('a &.txt'), item('資料'), item('b.txt')],
    undo: [restoreLine('a &.txt'), restoreLine('資料'), restoreLine('b.txt')],
    undoPaths: ['a &.txt', '資料', 'b.txt'],
  },
];

const CREATE_FOLDER: Case = {
  kind: 'create-folder',
  run: (operations) => operations.createFolder('docs/新 規&'),
  requests: ['POST /api/folders docs/新 規&'],
  items: [item('docs/新 規&')],
  undo: ['DELETE /api/folders placed/docs/新 規&'],
  undoPaths: ['placed/docs/新 規&'],
};

const ALL: readonly Case[] = [CREATE_FOLDER, ...MANY];

const named = (cases: readonly Case[]): Array<[string, Case]> => cases.map((one) => [one.kind, one]);

function caseOf(kind: Case['kind']): Case {
  const found = ALL.find((one) => one.kind === kind);
  if (found === undefined) throw new Error(`no case for ${kind}`);
  return found;
}

const MOVE = caseOf('move');
const REMOVE = caseOf('remove');

describe('見た目を持たないコアのファイルの操作(createFileOperations)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('要求と状態', () => {
    it('(F-006 基準 15) 作った直後は、操作も項目も無く、要求を送らない', () => {
      const fake = fakeFetch();

      expect(operationsOf(fake).getState()).toEqual({ kind: null, running: false, items: [], undoable: null });
      expect(fake.calls).toEqual([]);
    });

    it.each(named(ALL))('(F-006 基準 15) %s は、項目を渡された順に、約束の要求で送り、すべて done になる', async (_kind, one) => {
      const fake = fakeFetch();
      const operations = operationsOf(fake);

      await expect(one.run(operations)).resolves.toBeUndefined();

      expect(lines(fake)).toEqual(one.requests);
      expect(new Set(fake.calls.map((call) => call.contentType))).toEqual(
        new Set([one.kind === 'upload' ? 'application/octet-stream' : one.kind === 'remove' ? null : 'application/json']),
      );
      expect(operations.getState()).toEqual({ kind: one.kind, running: false, items: one.items, undoable: { kind: one.kind, count: one.items.length } });
    });

    it('(F-006 基準 15) upload は、渡された Blob の内容を本文で送る', async () => {
      const fake = fakeFetch();

      await caseOf('upload').run(operationsOf(fake));

      expect(await Promise.all(fake.calls.map((call) => new Response(call.body as Blob).text()))).toEqual(['one', 'three', 'x']);
    });

    it('(F-006 基準 15) baseUrl が同一オリジンのパスなら、JSON の要求もアップロードも、その下へ送る', async () => {
      const fake = fakeFetch(() => failure(503, 'files-unavailable'));
      const operations = operationsOf(fake, '/filetto');

      for (const one of ALL) await one.run(operations);

      expect(fake.calls).toHaveLength(13);
      for (const call of fake.calls) expect(call.input).toMatch(/^\/filetto\/api\//);
    });

    it('(F-006 基準 15) 前の応答を受けるまで次を送らず、項目は waiting・running・done と進む', async () => {
      const gates = [deferred<Response>(), deferred<Response>(), deferred<Response>()];
      const fake = fakeFetch((_call, index) => at(gates, index).promise);
      const operations = operationsOf(fake);

      const pending = MOVE.run(operations);
      const progress: string[][] = [];
      for (const [index, gate] of gates.entries()) {
        await settle();
        expect(fake.calls).toHaveLength(index + 1);
        expect(operations.getState()).toMatchObject({ kind: 'move', running: true });
        progress.push(operations.getState().items.map(({ status }) => status));
        gate.resolve(success(at(fake.calls, index)));
      }
      await pending;

      expect(progress).toEqual([
        ['running', 'waiting', 'waiting'],
        ['done', 'running', 'waiting'],
        ['done', 'done', 'running'],
      ]);
      expect(operations.getState()).toMatchObject({ running: false, items: MOVE.items });
    });

    it('(F-006 基準 15) 状態が変わるたびに購読者へ新しい状態を渡し、解除の後は呼ばない。渡し終えた状態は書き換えない', async () => {
      const operations = operationsOf(fakeFetch());
      const initial = operations.getState();
      expect(operations.getState()).toBe(initial);
      const seen: FileOperationsState[] = [];
      const copies: FileOperationsState[] = [];
      const unsubscribe = operations.subscribe((state: FileOperationsState) => {
        seen.push(state);
        copies.push(structuredClone(state));
      });

      await REMOVE.run(operations);

      expect(at(seen, 0).running).toBe(true);
      expect(seen.at(-1)).toBe(operations.getState());
      expect(seen.at(-1)?.running).toBe(false);
      expect(new Set([initial, ...seen]).size).toBe(seen.length + 1);
      expect(seen).toEqual(copies);
      expect(initial).toEqual({ kind: null, running: false, items: [], undoable: null });

      unsubscribe();
      const count = seen.length;
      await operations.undo();
      expect(seen).toHaveLength(count);
    });

    it('(F-006 基準 15) 実行中に呼ばれた操作(undo を含む)は、要求を送らず、状態も変えずに終わる', async () => {
      const gate = deferred<Response>();
      const fake = fakeFetch((call, index) => (index === 1 ? gate.promise : success(call)));
      const operations = operationsOf(fake);
      await operations.createFolder('first');
      const pending = operations.createFolder('second');
      await settle();
      const during = operations.getState();
      expect(during.running).toBe(true);

      for (const one of ALL) await one.run(operations);
      await operations.undo();

      expect(operations.getState()).toBe(during);
      expect(fake.calls).toHaveLength(2);
      gate.resolve(success(at(fake.calls, 1)));
      await pending;
      expect(fake.calls).toHaveLength(2);
      expect(statuses(operations)).toEqual(['second done']);
    });

    it('(F-006 基準 15) 空の配列では、要求を送らず、状態(取り消せる操作を含む)も変えない', async () => {
      const fake = fakeFetch();
      const operations = operationsOf(fake);
      await operations.createFolder('first');
      const before = operations.getState();

      await operations.upload([]);
      await operations.copy([]);
      await operations.move([]);
      await operations.remove([]);

      expect(operations.getState()).toBe(before);
      expect(fake.calls).toHaveLength(1);
    });

    it('(F-006 基準 15) 一覧とゴミ箱の部品の状態を変えず、取り直しもしない', async () => {
      const fake = fakeFetch();
      const client = createFilettoClient({ baseUrl: BASE_URL, fetch: fake.fetch });
      const browser = client.createFileBrowser();
      const trash = client.createTrash();
      await browser.navigate('');
      await trash.load();
      const before = [browser.getState(), trash.getState()];
      const operations = client.createFileOperations();

      await REMOVE.run(operations);
      await operations.undo();

      expect(browser.getState()).toBe(before[0]);
      expect(trash.getState()).toBe(before[1]);
      expect(lines(fake, 2).filter((sent) => sent.startsWith('GET'))).toEqual([]);
    });

    it('(F-006 基準 15) React と Vue のアダプタが、操作の前後の状態を読める', async () => {
      const operations = operationsOf(fakeFetch());
      const View = () => createElement('p', null, String(useReactStore(operations).kind));
      const scope = effectScope();
      const vue = scope.run(() => useVueFiletto(operations));
      if (vue === undefined) throw new Error('the effect scope must run');
      try {
        expect([renderToString(createElement(View)), vue.state.kind]).toEqual(['<p>null</p>', null]);
        await vue.createFolder('new');
        expect([renderToString(createElement(View)), vue.state.kind]).toEqual(['<p>create-folder</p>', 'create-folder']);
      } finally {
        scope.stop();
      }
    });
  });

  describe('一部の失敗', () => {
    it.each(named(MANY))('(F-006 基準 17) %s の 2 件目が失敗しても 3 件目を送り、成功した項目と、失敗した項目の誤りのコードを持つ', async (_kind, one) => {
      const fake = fakeFetch(failingAt([1]));
      const operations = operationsOf(fake);

      await expect(one.run(operations)).resolves.toBeUndefined();

      expect(lines(fake)).toEqual(one.requests);
      const failed = { ...at(one.items, 1), status: 'failed', error: { code: 'conflict' }, loaded: 0 };
      expect(operations.getState()).toEqual({
        kind: one.kind,
        running: false,
        items: [one.items[0], failed, one.items[2]],
        undoable: { kind: one.kind, count: 2 },
      });
    });

    it('(F-006 基準 17) 誤りのコードは、項目ごとに別に持つ(サーバーのコード・network・invalid-response)', async () => {
      const answers: ReadonlyArray<() => Answer> = [
        () => failure(404, 'not-found'),
        refused,
        () => json(500, { error: { message: 'no code' } }),
        () => new Response('Bad Gateway', { status: 502 }),
        () => failure(413, 'too-large'),
      ];
      const operations = operationsOf(fakeFetch((_call, index) => at(answers, index)()));

      await operations.remove(answers.map((_answer, index) => ({ path: `${index}`, kind: 'file' })));

      expect(statuses(operations)).toEqual(['0 not-found', '1 network', '2 invalid-response', '3 invalid-response', '4 too-large']);
      expect(operations.getState().items.every(({ status }) => status === 'failed')).toBe(true);
      expect(operations.getState().undoable).toBeNull();
    });

    it.each<[string, Case['kind'], number, unknown]>([
      ['create-folder の path が無い', 'create-folder', 201, {}],
      ['upload の path が文字列でない', 'upload', 201, { path: 1, size: 1, sha256: '' }],
      ['copy の to が無い', 'copy', 201, { kind: 'file', from: 'a' }],
      ['copy の kind が無い', 'copy', 201, { from: 'a', to: 'b' }],
      ['move の to が無い', 'move', 200, { kind: 'move', from: 'a' }],
      ['remove の id が文字列でない', 'remove', 200, { id: 7, originalPath: 'a' }],
      ['本文が null', 'move', 200, null],
    ])('(F-006 基準 17) 成功の応答が約束の形でなければ、その項目は invalid-response で、取り消しの対象にしない: %s', async (_label, kind, status, body) => {
      const operations = operationsOf(fakeFetch(() => json(status, body)));

      await caseOf(kind).run(operations);

      for (const one of operations.getState().items) expect(one).toMatchObject({ status: 'failed', error: { code: 'invalid-response' }, loaded: 0 });
      expect(operations.getState()).toMatchObject({ running: false, undoable: null });
    });
  });

  describe('元に戻す', () => {
    it.each(named(ALL))('(F-006 基準 16) %s を、行った逆の順に、応答のパスか id で取り消す。取り消した後は、もう取り消せない', async (_kind, one) => {
      const fake = fakeFetch();
      const operations = operationsOf(fake);
      await one.run(operations);
      const sent = fake.calls.length;

      await expect(operations.undo()).resolves.toBeUndefined();

      expect(lines(fake, sent)).toEqual([...one.undo].reverse());
      const state = operations.getState();
      expect(state).toMatchObject({ kind: 'undo', running: false, undoable: null });
      expect(state.items.map((undone) => undone.path).sort()).toEqual([...one.undoPaths].sort());
      for (const undone of state.items) expect(undone).toMatchObject({ status: 'done', error: null, loaded: 0, size: 0 });

      const total = fake.calls.length;
      await operations.undo();
      expect(operations.getState()).toBe(state);
      expect(fake.calls).toHaveLength(total);
    });

    it('(F-006 基準 16) 何も行っていなければ、要求を送らず、状態も変えない', async () => {
      const fake = fakeFetch();
      const operations = operationsOf(fake);
      const before = operations.getState();

      await operations.undo();

      expect(operations.getState()).toBe(before);
      expect(fake.calls).toEqual([]);
    });

    it.each(named(MANY))('(F-006 基準 16・17) %s の一部が失敗していたら、成功した項目だけを取り消す', async (_kind, one) => {
      const fake = fakeFetch(failingAt([1]));
      const operations = operationsOf(fake);
      await one.run(operations);

      await operations.undo();

      expect(lines(fake, 3)).toEqual([one.undo[2], one.undo[0]]);
      expect(operations.getState().undoable).toBeNull();
    });

    it('(F-006 基準 16) 取り消すのは直前の 1 回だけで、その前の操作へはさかのぼらない', async () => {
      const fake = fakeFetch();
      const operations = operationsOf(fake);
      await MOVE.run(operations);
      await CREATE_FOLDER.run(operations);
      expect(operations.getState().undoable).toEqual({ kind: 'create-folder', count: 1 });

      await operations.undo();
      await operations.undo();

      expect(lines(fake, 4)).toEqual(CREATE_FOLDER.undo);
    });

    it('(F-006 基準 16・17) 1 件も成功しなかった操作の後は、その前の操作を取り消せる', async () => {
      const fake = fakeFetch(failingAt([3, 4, 5]));
      const operations = operationsOf(fake);
      await MOVE.run(operations);
      await REMOVE.run(operations);
      expect(operations.getState()).toMatchObject({ kind: 'remove', undoable: { kind: 'move', count: 3 } });

      await operations.undo();

      expect(lines(fake, 6)).toEqual([...MOVE.undo].reverse());
      expect(operations.getState().undoable).toBeNull();
    });

    it('(F-006 基準 16) 取り消しの間は kind が undo、running が true で、ほかの操作は何もしない', async () => {
      const gate = deferred<Response>();
      const fake = fakeFetch((call, index) => (index === 3 ? gate.promise : success(call)));
      const operations = operationsOf(fake);
      await MOVE.run(operations);

      const pending = operations.undo();
      await settle();
      const during = operations.getState();
      expect(during).toMatchObject({ kind: 'undo', running: true });
      expect(during.items.map(({ status }) => status).sort()).toEqual(['running', 'waiting', 'waiting']);
      await operations.undo();
      await CREATE_FOLDER.run(operations);

      expect(operations.getState()).toBe(during);
      expect(fake.calls).toHaveLength(4);
      gate.resolve(success(at(fake.calls, 3)));
      await pending;
      expect(lines(fake, 3)).toEqual([...MOVE.undo].reverse());
    });

    it.each(named(MANY))('(F-006 基準 16・17) %s の取り消しの一部が失敗しても残りを続け、もう一度の undo は失敗した項目だけをやり直す', async (_kind, one) => {
      // Calls 3 to 5 are the undo of the items 2, 1 and 0
      const fake = fakeFetch(failingAt([4]));
      const operations = operationsOf(fake);
      await one.run(operations);

      await operations.undo();

      expect(lines(fake, 3)).toEqual([...one.undo].reverse());
      const state = operations.getState();
      expect(state).toMatchObject({ kind: 'undo', running: false, undoable: { kind: one.kind, count: 1 } });
      expect(statuses(operations).sort()).toEqual([`${one.undoPaths[0]} done`, `${one.undoPaths[1]} conflict`, `${one.undoPaths[2]} done`].sort());

      await operations.undo();

      expect(lines(fake, 6)).toEqual([one.undo[1]]);
      expect(statuses(operations)).toEqual([`${one.undoPaths[1]} done`]);
      expect(operations.getState().undoable).toBeNull();
    });

    it('(F-006 基準 16・17) 取り消しがすべて通信の失敗なら全部を残し、やり直しも、行った逆の順で送る', async () => {
      const fake = fakeFetch(failingAt([3, 4, 5], refused));
      const operations = operationsOf(fake);
      await MOVE.run(operations);

      await expect(operations.undo()).resolves.toBeUndefined();
      expect(operations.getState().items.map(({ error }) => error)).toEqual([{ code: 'network' }, { code: 'network' }, { code: 'network' }]);
      expect(operations.getState().undoable).toEqual({ kind: 'move', count: 3 });

      await operations.undo();
      expect(lines(fake, 6)).toEqual([...MOVE.undo].reverse());
      expect(operations.getState().undoable).toBeNull();
    });

    it('(F-006 基準 16) 取り消しの一部が失敗した後に別の操作が成功したら、取り消せるのはその操作だけ', async () => {
      const fake = fakeFetch(failingAt([4]));
      const operations = operationsOf(fake);
      await MOVE.run(operations);
      await operations.undo();
      await CREATE_FOLDER.run(operations);
      expect(operations.getState().undoable).toEqual({ kind: 'create-folder', count: 1 });

      await operations.undo();
      await operations.undo();

      expect(lines(fake, 7)).toEqual(CREATE_FOLDER.undo);
    });
  });

  describe('アップロードの進み具合', () => {
    /** Calls the on... property and the listeners, like a browser */
    class Target extends EventTarget {
      emit(name: string, fields: object = {}): void {
        const event = Object.assign(new Event(name), fields);
        const handler = (this as unknown as Record<string, unknown>)[`on${name}`];
        if (typeof handler === 'function') handler.call(this, event);
        this.dispatchEvent(event);
      }
    }

    let requests: FakeXhr[];

    class FakeXhr extends Target {
      readonly upload = new Target();
      readonly headers = new Headers();
      responseType = '';
      readyState = 0;
      status = 0;
      method = '';
      url = '';
      body: unknown;
      #text = '';

      open(method: string, url: string): void {
        this.method = method;
        this.url = url;
        this.readyState = 1;
      }

      setRequestHeader(name: string, value: string): void {
        this.headers.set(name, value);
      }

      send(body: unknown): void {
        this.body = body;
        requests.push(this);
      }

      get responseText(): string {
        if (this.responseType !== '' && this.responseType !== 'text') throw new Error('InvalidStateError');
        return this.#text;
      }

      get response(): unknown {
        if (this.responseType !== 'json') return this.#text;
        try {
          return JSON.parse(this.#text) as unknown;
        } catch {
          return null;
        }
      }

      progress(loaded: number, total: number): void {
        this.upload.emit('progress', { lengthComputable: true, loaded, total });
      }

      finish(status: number, text: string): void {
        this.status = status;
        this.#text = text;
        this.#end('load');
      }

      fail(): void {
        this.#end('error');
      }

      #end(name: string): void {
        this.readyState = 4;
        this.emit('readystatechange');
        this.emit(name);
        this.emit('loadend');
      }
    }

    const uploaded = (target: string): string => JSON.stringify({ path: target, size: 1, sha256: '' });
    const FILES = [
      { path: 'up/1 &.bin', content: new Blob(['x'.repeat(10)]) },
      { path: 'up/二.bin', content: new Blob(['y'.repeat(20)]) },
    ];

    beforeEach(() => {
      requests = [];
    });

    it('(F-006 基準 15) fetch を渡していなければ、呼ぶ時点の XMLHttpRequest で 1 件ずつ送り、送ったバイト数を loaded に写す', async () => {
      const operations = createFilettoClient({ baseUrl: BASE_URL }).createFileOperations();
      const fetched = fakeFetch();
      vi.stubGlobal('XMLHttpRequest', FakeXhr);
      vi.stubGlobal('fetch', fetched.fetch);
      const seen: number[] = [];
      operations.subscribe((state: FileOperationsState) => seen.push(at(state.items, 0).loaded));
      const loaded = (): number[] => operations.getState().items.map((one) => one.loaded);

      const pending = operations.upload(FILES);
      await settle();

      expect(requests).toHaveLength(1);
      const first = at(requests, 0);
      const url = new URL(first.url);
      expect([first.method, `${url.origin}${url.pathname}`, url.searchParams.get('path')]).toEqual(['POST', `${BASE_URL}/api/files/content`, 'up/1 &.bin']);
      expect(first.headers.get('content-type')).toBe('application/octet-stream');
      expect(first.body).toBe(at(FILES, 0).content);
      expect(operations.getState().items).toEqual([item('up/1 &.bin', { status: 'running', size: 10 }), item('up/二.bin', { status: 'waiting', size: 20 })]);

      first.progress(4, 10);
      expect(loaded()).toEqual([4, 0]);
      first.progress(7, 10);
      expect(loaded()).toEqual([7, 0]);
      expect(seen).toEqual(expect.arrayContaining([4, 7]));
      first.finish(201, uploaded('up/1 &.bin'));
      await settle();

      expect(requests).toHaveLength(2);
      const second = at(requests, 1);
      expect(loaded()).toEqual([10, 0]);
      second.progress(5, 20);
      expect(loaded()).toEqual([10, 5]);
      second.finish(201, uploaded('up/二.bin'));
      await pending;

      expect(operations.getState()).toEqual({
        kind: 'upload',
        running: false,
        items: [item('up/1 &.bin', { loaded: 10, size: 10 }), item('up/二.bin', { loaded: 20, size: 20 })],
        undoable: { kind: 'upload', count: 2 },
      });
      expect(fetched.calls).toEqual([]);

      await operations.undo();
      expect(lines(fetched)).toEqual(['DELETE /api/files up/二.bin', 'DELETE /api/files up/1 &.bin']);
    });

    it.each<[string, (request: FakeXhr) => void, string]>([
      ['サーバーの誤り', (request) => request.finish(413, JSON.stringify({ error: { code: 'too-large', message: '' } })), 'too-large'],
      ['接続の失敗', (request) => request.fail(), 'network'],
      ['JSON でない誤り', (request) => request.finish(502, 'Bad Gateway'), 'invalid-response'],
      ['path の無い成功', (request) => request.finish(201, '{}'), 'invalid-response'],
    ])('(F-006 基準 15・17) XMLHttpRequest の%sでは、その項目だけが失敗して loaded が 0 に戻り、次を続ける', async (_label, finish, code) => {
      vi.stubGlobal('XMLHttpRequest', FakeXhr);
      const operations = createFilettoClient({ baseUrl: BASE_URL }).createFileOperations();
      const pending = operations.upload(FILES);
      await settle();

      at(requests, 0).progress(6, 10);
      finish(at(requests, 0));
      await settle();
      at(requests, 1).finish(201, uploaded('up/二.bin'));
      await expect(pending).resolves.toBeUndefined();

      expect(operations.getState()).toEqual({
        kind: 'upload',
        running: false,
        items: [item('up/1 &.bin', { status: 'failed', error: { code }, size: 10 }), item('up/二.bin', { loaded: 20, size: 20 })],
        undoable: { kind: 'upload', count: 1 },
      });
    });

    it('(F-006 基準 15) fetch を渡していれば XMLHttpRequest を使わず、loaded は応答を受けるまで 0、成功したら size', async () => {
      vi.stubGlobal('XMLHttpRequest', FakeXhr);
      const gate = deferred<Response>();
      const fake = fakeFetch(() => gate.promise);
      const operations = operationsOf(fake);

      const pending = operations.upload(FILES.slice(0, 1));
      await settle();
      expect(operations.getState().items).toEqual([item('up/1 &.bin', { status: 'running', size: 10 })]);
      gate.resolve(success(at(fake.calls, 0)));
      await pending;

      expect(operations.getState().items).toEqual([item('up/1 &.bin', { loaded: 10, size: 10 })]);
      expect(requests).toEqual([]);
    });
  });

  describe('実物のサーバーへつなぐ', () => {
    let tempRoot: string;
    let sourceDir: string;
    let running: Running | undefined;
    let operations: FileOperations;

    function disk(): string[] {
      return fs
        .readdirSync(sourceDir, { recursive: true, withFileTypes: true })
        .map((dirent) => {
          const absolute = path.join(dirent.parentPath, dirent.name);
          const relative = path.relative(sourceDir, absolute).split(path.sep).join('/');
          return dirent.isFile() ? `${relative}: ${fs.readFileSync(absolute, 'utf8')}` : `${relative}/`;
        })
        .sort();
    }

    async function idOf(target: string): Promise<string | undefined> {
      const folder = path.posix.dirname(target);
      const response = await running?.handle(new Request(`http://localhost/api/files?path=${encodeURIComponent(folder)}`));
      const { entries } = (await response?.json()) as { entries: { path: string; id?: string }[] };
      return entries.find((entry) => entry.path === target)?.id;
    }

    beforeEach(async () => {
      tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-core-operations-')));
      sourceDir = path.join(tempRoot, 'source');
      fs.mkdirSync(path.join(sourceDir, 'docs', 'sub'), { recursive: true });
      for (const file of ['a &.txt', 'b.txt', 'docs/c.txt', 'docs/sub/d.txt']) fs.writeFileSync(path.join(sourceDir, file), `content of ${file}`);
      running = undefined;
      const result = await start({
        env: {
          FILETTO_SOURCE_PATH: sourceDir,
          FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
          FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
          FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
        },
        stderr: { write: () => true },
        listen: false,
        ingestion: false,
      });
      if (!result.ok) throw new Error(`the server must start, but the exit code was ${result.exitCode}`);
      const server = result.running;
      running = server;
      const fetch = (async (input: string, init?: RequestInit) => await server.handle(new Request(input, init))) as FetchLike;
      operations = createFilettoClient({ baseUrl: 'http://localhost', fetch }).createFileOperations();
    }, SERVER_TIMEOUT_MS);

    afterEach(async () => {
      try {
        await running?.close();
      } catch {
        // cleanup only
      }
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }, SERVER_TIMEOUT_MS);

    it(
      '(F-006 基準 15・16) どの操作もディスクを変え、元に戻すと、ディスクもファイルの ID も操作の前と同じになる',
      async () => {
        const steps: ReadonlyArray<readonly [string, () => Promise<void>, string]> = [
          ['create-folder', () => operations.createFolder('docs/新 規'), 'docs/新 規/'],
          ['upload', () => operations.upload([{ path: 'docs/u.txt', content: new Blob(['内容']) }]), 'docs/u.txt: 内容'],
          ['copy', () => operations.copy([{ from: 'a &.txt', to: 'docs/a.txt' }, { from: 'docs', to: 'docs 2' }]), 'docs 2/a.txt: content of a &.txt'],
          // The second item moves what the first one placed: only the reverse order can undo it
          [
            'move',
            () =>
              operations.move([
                { from: 'b.txt', to: 'docs/b2.txt', kind: 'file' },
                { from: 'docs', to: '移動', kind: 'directory' },
              ]),
            '移動/b2.txt: content of b.txt',
          ],
        ];
        const files = ['a &.txt', 'b.txt', 'docs/c.txt', 'docs/sub/d.txt'];
        const ids = await Promise.all(files.map(idOf));
        expect(ids.every((id) => typeof id === 'string')).toBe(true);
        const before = disk();

        for (const [label, run, expected] of steps) {
          await run();
          expect(operations.getState().items.map(({ error }) => error), label).toEqual(operations.getState().items.map(() => null));
          expect(disk(), label).toContain(expected);

          await operations.undo();
          expect(operations.getState(), label).toMatchObject({ kind: 'undo', undoable: null });
          expect(disk(), label).toEqual(before);
          expect(await Promise.all(files.map(idOf)), label).toEqual(ids);
        }

        await operations.remove([{ path: 'a &.txt', kind: 'file' }, { path: 'docs', kind: 'directory' }]);
        expect(disk()).toEqual(['b.txt: content of b.txt']);
        await operations.undo();
        expect(disk()).toEqual(before);
        expect(await Promise.all(files.map(idOf))).toEqual(ids);
      },
      SERVER_TIMEOUT_MS,
    );

    it(
      '(F-006 基準 16・17) 一部だけが移動できたとき、元に戻すと、移動できた項目だけが戻る。戻す先がふさがっていれば、空けてからやり直せる',
      async () => {
        const before = disk();
        await operations.move([
          { from: 'a &.txt', to: 'moved.txt', kind: 'file' },
          { from: 'docs/c.txt', to: 'b.txt', kind: 'file' },
          { from: 'docs/sub', to: 'sub', kind: 'directory' },
        ]);
        expect(statuses(operations)).toEqual(['a &.txt done', 'docs/c.txt conflict', 'docs/sub done']);
        expect(operations.getState().undoable).toEqual({ kind: 'move', count: 2 });

        const blocker = path.join(sourceDir, 'a &.txt');
        fs.writeFileSync(blocker, 'someone else');
        await operations.undo();
        expect(statuses(operations).sort()).toEqual(['moved.txt conflict', 'sub done']);
        expect(operations.getState().undoable).toEqual({ kind: 'move', count: 1 });
        expect(disk()).toEqual([...before.filter((one) => !one.startsWith('a &')), 'a &.txt: someone else', 'moved.txt: content of a &.txt'].sort());

        fs.rmSync(blocker);
        await operations.undo();
        expect(operations.getState().undoable).toBeNull();
        expect(disk()).toEqual(before);
      },
      SERVER_TIMEOUT_MS,
    );
  });
});
