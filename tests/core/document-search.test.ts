import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope } from 'vue';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type {
  DocumentSearch,
  DocumentSearchState,
  FilettoClientOptions,
  Passage,
  SearchHit,
  SearchNote,
  SearchTarget,
} from '../../packages/core/src/index.js';
import { bind } from '../../packages/dom/src/index.js';
import { useFilettoStore as useReactStore } from '../../packages/react/src/index.js';
import { toReadable } from '../../packages/svelte/src/index.js';
import { useFiletto as useVueFiletto } from '../../packages/vue/src/index.js';
import type { Segment } from '../../src/derived/index.js';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;
type Location = SearchHit['location'];
type Answer = Response | Promise<Response>;

interface FetchCall {
  readonly input: string;
  /** upper case; a call without a method reads as GET */
  readonly method: string;
  readonly url: URL;
  readonly body: string | undefined;
}

interface FakeFetch {
  readonly fetch: FetchLike;
  readonly calls: FetchCall[];
}

interface SearchBody {
  readonly mode: 'hybrid' | 'text-only';
  readonly pending: number;
  readonly failed: number;
  readonly unprocessed: readonly { path: string; reason: string }[];
  readonly hits: readonly SearchHit[];
}

const BASE_URL = 'http://localhost:8787';
const SERVER_TIMEOUT_MS = 60_000;
const UNKNOWN: Location = { status: 'unknown' };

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

function plain(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain' } });
}

function failure(status: number, code: string): Response {
  return json(status, { error: { code, message: `zzq message for ${code}` } });
}

function refused(): Promise<Response> {
  return Promise.reject(new TypeError('fetch failed'));
}

function known(kind: string, start: number, length: number, label = `zzq-${kind}`): Location {
  return { status: 'known', label, positions: [{ kind, index: 1 }], range: { start, length } };
}

function hitOf(name: string, location: Location, notes: SearchNote[] = []): SearchHit {
  return {
    text: `excerpt of ${name}`,
    score: 0.5,
    revision: `rev-${name}`,
    files: [
      { id: `id-${name}`, name: `${name}.txt`, path: `docs/${name}.txt` },
      { id: `id-${name}-copy`, name: `${name}-copy.txt`, path: `docs/${name}-copy.txt` },
    ],
    location,
    notes,
  };
}

function searchBody(hits: readonly SearchHit[], overrides: Partial<SearchBody> = {}): SearchBody {
  return { mode: 'hybrid', pending: 0, failed: 0, unprocessed: [], hits, ...overrides };
}

const isSearch = (call: FetchCall): boolean => call.method === 'GET' && call.url.pathname === '/api/search';
const isText = (call: FetchCall): boolean => call.method === 'GET' && /^\/api\/documents\/[^/]+\/text$/.test(call.url.pathname);

const queryOf = (call: FetchCall): string => call.url.searchParams.get('q') ?? '';
const documentIdOf = (call: FetchCall): string => decodeURIComponent(call.url.pathname.split('/')[3] ?? '');

/** What GET /api/documents/{id}/text answers when the document has the text `full` (counted in code points). */
function documentText(call: FetchCall, full: string): Response {
  const points = [...full];
  const first = Number(call.url.searchParams.get('start') ?? '0');
  const length = call.url.searchParams.get('length');
  const text = points.slice(first, length === null ? undefined : first + Number(length)).join('');
  const id = documentIdOf(call);
  return json(200, {
    id,
    name: `${id}.txt`,
    path: `docs/${id}.txt`,
    revision: call.url.searchParams.get('revision') ?? '',
    status: 'ok',
    totalCharacters: points.length,
    start: first,
    text,
  });
}

function fakeFetch(responder: (call: FetchCall, index: number) => Answer): FakeFetch {
  const calls: FetchCall[] = [];
  const fetch: FetchLike = (input, init) => {
    const call: FetchCall = {
      input,
      method: (init?.method ?? 'GET').toUpperCase(),
      url: new URL(input, 'http://base.test'),
      body: init?.body,
    };
    calls.push(call);
    try {
      return Promise.resolve(responder(call, calls.length - 1));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return { fetch, calls };
}

function makeSearch(fake: FakeFetch, baseUrl = BASE_URL): DocumentSearch {
  return createFilettoClient({ baseUrl, fetch: fake.fetch }).createDocumentSearch();
}

interface Opened {
  readonly search: DocumentSearch;
  readonly fake: FakeFetch;
  /** The requests for the text of a document, in the order in which they were sent */
  textCalls(): FetchCall[];
  /** The target of the hit at `index` (taken from the state) */
  target(index: number): SearchTarget;
}

/** A search that has already found `hits`; `answer` answers every other request. */
async function opened(hits: readonly SearchHit[], answer: (call: FetchCall, textIndex: number) => Answer): Promise<Opened> {
  let texts = 0;
  const fake = fakeFetch((call) => {
    if (isSearch(call)) return json(200, searchBody(hits));
    return answer(call, isText(call) ? texts++ : -1);
  });
  const search = makeSearch(fake);
  await search.search('zzq');
  expect(search.getState().hits).toEqual(hits);
  return {
    search,
    fake,
    textCalls: () => fake.calls.filter(isText),
    target: (index) => ({ hit: at(search.getState().hits, index) }),
  };
}

function rangeOf(call: FetchCall): { start: string | null; length: string | null; revision: string | null } {
  const { searchParams } = call.url;
  return { start: searchParams.get('start'), length: searchParams.get('length'), revision: searchParams.get('revision') };
}

/** `count` different-looking characters, so that a shift by one is visible. */
function filler(count: number, offset = 0): string {
  return Array.from({ length: count }, (_, index) => String.fromCodePoint(0x4e00 + ((index + offset) % 5000))).join('');
}

function textPassage(passage: Passage | null): { before: string; text: string; after: string } {
  if (passage?.status !== 'text') throw new Error(`the passage must be text, but it is ${JSON.stringify(passage)}`);
  return { before: passage.before, text: passage.text, after: passage.after };
}

describe('見た目を持たないコアの検索(createDocumentSearch)', () => {
  describe('検索の要求', () => {
    it('F-003/AC-52 作った直後は、検索していない状態で、要求を送らない', () => {
      const fake = fakeFetch(() => json(200, searchBody([])));

      expect(makeSearch(fake).getState()).toEqual({
        query: '',
        searched: false,
        mode: null,
        pending: 0,
        failed: 0,
        unprocessed: [],
        hits: [],
        loading: false,
        error: null,
        selected: null,
        passage: null,
      });
      expect(fake.calls).toEqual([]);
    });

    it.each([
      ['空', ''],
      ['半角の空白だけ', '   '],
      ['全角の空白・タブ・改行だけ', '\u3000\t\n'],
    ])('F-003/AC-52 検索語が%sなら、要求を送らず、状態も前の結果も変えない', async (_label, query) => {
      const { search, fake } = await opened([hitOf('a', UNKNOWN)], () => refused());
      const before = search.getState();

      await expect(search.search(query)).resolves.toBeUndefined();

      expect(fake.calls).toHaveLength(1);
      expect(search.getState()).toEqual(before);
    });

    it.each([
      ['日本語', '見積書 令和'],
      ['記号', 'a&b=c?d#e/f+g%20"h"'],
      ['絵文字', '\u{1F363}と\u{20BB7}'],
    ])('F-003/AC-52 %sの検索語は、encodeURIComponent した値で GET /api/search?q= へ 1 回送る', async (_label, query) => {
      const fake = fakeFetch(() => json(200, searchBody([])));
      const search = makeSearch(fake);

      await search.search(query);

      expect(fake.calls).toHaveLength(1);
      const call = at(fake.calls, 0);
      expect(call.method).toBe('GET');
      expect(call.input).toBe(`${BASE_URL}/api/search?q=${encodeURIComponent(query)}`);
      expect(queryOf(call)).toBe(query);
      expect(search.getState().query).toBe(query);
    });

    it('F-003/AC-52 検索語の前後の空白は、除いて送る', async () => {
      const fake = fakeFetch(() => json(200, searchBody([])));

      await makeSearch(fake).search(' \u3000見積 書\n');

      expect(at(fake.calls, 0).input).toBe(`${BASE_URL}/api/search?q=${encodeURIComponent('見積 書')}`);
    });

    it('F-003/AC-52 baseUrl が同一オリジンのパスなら、その下の /api/search へ送る', async () => {
      const fake = fakeFetch(() => json(200, searchBody([])));

      await makeSearch(fake, '/filetto').search('a');

      expect(at(fake.calls, 0).input).toBe('/filetto/api/search?q=a');
    });
  });

  describe('検索の結果', () => {
    it('F-003/AC-52 成功すると、候補・付記・未処理と失敗の件数・方式を、応答の値のまま公開する(付記の文言も変えない)', async () => {
      const note: SearchNote = { code: 'glyph-remaining', message: 'zzq サーバーの文言 {where}', location: known('ordinal', 3, 2) };
      const unreadable: SearchNote = { code: 'unreadable', message: 'zzq 2 つめの文言', location: UNKNOWN };
      const body = searchBody([hitOf('a', known('ordinal', 0, 5), [note, unreadable]), hitOf('b', UNKNOWN)], {
        mode: 'text-only',
        pending: 12,
        failed: 3,
        unprocessed: [
          { path: 'docs/p.pdf', reason: 'pending' },
          { path: 'docs/q.pdf', reason: 'timeout' },
        ],
      });
      const search = makeSearch(fakeFetch(() => json(200, body)));

      await search.search('見積');

      expect(search.getState()).toEqual({
        ...body,
        query: '見積',
        searched: true,
        loading: false,
        error: null,
        selected: null,
        passage: null,
      });
    });

    it('F-003/AC-52 候補が 0 件でも、検索した状態(searched)になる', async () => {
      const search = makeSearch(fakeFetch(() => json(200, searchBody([]))));

      await search.search('zzq');

      expect(search.getState()).toMatchObject({ searched: true, query: 'zzq', hits: [], error: null });
    });

    it('F-003/AC-52 送ってから終わるまで loading は true で、前の結果と、その検索語を残す', async () => {
      const gate = deferred<Response>();
      const first = searchBody([hitOf('a', UNKNOWN)], { pending: 4, failed: 1 });
      const second = searchBody([hitOf('b', UNKNOWN)]);
      const search = makeSearch(fakeFetch((call) => (queryOf(call) === 'one' ? json(200, first) : gate.promise)));
      await search.search('one');

      const running = search.search('two');
      await settle();

      expect(search.getState()).toMatchObject({ ...first, loading: true, query: 'one', searched: true });

      gate.resolve(json(200, second));
      await running;

      expect(search.getState()).toMatchObject({ ...second, loading: false, query: 'two', searched: true });
    });

    it('F-003/AC-52 検索し直して成功すると、selected と passage は null に戻る', async () => {
      const { search, target } = await opened([hitOf('a', known('ordinal', 0, 2))], (call) => documentText(call, 'abcdef'));
      await search.select(target(0));
      expect(search.getState().passage?.status).toBe('text');

      await search.search('again');

      expect(search.getState().selected).toBeNull();
      expect(search.getState().passage).toBeNull();
    });
  });

  describe('検索の誤り', () => {
    const failures: ReadonlyArray<[string, () => Answer, string]> = [
      ['400(invalid-request)', () => failure(400, 'invalid-request'), 'invalid-request'],
      ['503(search-unavailable)', () => failure(503, 'search-unavailable'), 'search-unavailable'],
      ['接続の失敗', refused, 'network'],
      ['502 で本文が JSON でない', () => plain(502, 'Bad Gateway'), 'invalid-response'],
      ['200 で本文が JSON でない', () => plain(200, '<html></html>'), 'invalid-response'],
      ['200 で本文が null', () => json(200, null), 'invalid-response'],
      ['hits が無い', () => json(200, { mode: 'hybrid', pending: 0, failed: 0, unprocessed: [] }), 'invalid-response'],
      ['hits が配列でない', () => json(200, { ...searchBody([]), hits: {} }), 'invalid-response'],
      ['unprocessed が配列でない', () => json(200, { ...searchBody([]), unprocessed: 'zzq' }), 'invalid-response'],
    ];

    it.each(failures)('F-003/AC-52 %s のとき、search は解決し、error に code が入り、前の結果は残る', async (_label, respond, code) => {
      const first = searchBody([hitOf('a', UNKNOWN)], { pending: 2, failed: 1, unprocessed: [{ path: 'p', reason: 'pending' }] });
      const search = makeSearch(fakeFetch((_call, index) => (index === 0 ? json(200, first) : respond())));
      await search.search('one');

      await expect(search.search('two')).resolves.toBeUndefined();

      expect(search.getState()).toMatchObject({ ...first, query: 'one', searched: true, loading: false, error: { code } });
    });

    it('F-003/AC-52 最初の検索が失敗したら、searched は false のまま。次に成功すると error は null に戻る', async () => {
      const search = makeSearch(fakeFetch((_call, index) => (index === 0 ? refused() : json(200, searchBody([])))));

      await search.search('one');
      expect(search.getState()).toMatchObject({ searched: false, query: '', mode: null, hits: [], loading: false, error: { code: 'network' } });

      await search.search('two');
      expect(search.getState()).toMatchObject({ searched: true, query: 'two', loading: false, error: null });
    });
  });

  describe('検索の順番の入れ替わり', () => {
    async function twoSearches(): Promise<{
      search: DocumentSearch;
      first: Deferred<Response>;
      second: Deferred<Response>;
      done: Promise<unknown>;
    }> {
      const first = deferred<Response>();
      const second = deferred<Response>();
      const search = makeSearch(fakeFetch((call) => (queryOf(call) === 'one' ? first.promise : second.promise)));
      const done = Promise.all([search.search('one'), search.search('two')]);
      await settle();
      return { search, first, second, done };
    }

    const late: ReadonlyArray<[string, (gate: Deferred<Response>) => void]> = [
      ['結果', (gate) => gate.resolve(json(200, searchBody([hitOf('old', UNKNOWN)], { pending: 9 })))],
      ['誤り', (gate) => gate.resolve(failure(503, 'search-unavailable'))],
      ['接続の失敗', (gate) => gate.reject(new TypeError('fetch failed'))],
    ];

    it.each(late)('F-003/AC-52 後の検索が終わった後に届いた、前の検索の%sは捨てる', async (_label, finish) => {
      const { search, first, second, done } = await twoSearches();
      second.resolve(json(200, searchBody([hitOf('new', UNKNOWN)])));
      await settle();
      const settled = search.getState();
      expect(settled).toMatchObject({ query: 'two', loading: false, hits: [hitOf('new', UNKNOWN)] });

      finish(first);
      await done;

      expect(search.getState()).toEqual(settled);
    });

    it.each(late)('F-003/AC-52 前の検索の%sが先に届いても状態へ入れず、loading は最後の検索が終わるまで true', async (_label, finish) => {
      const { search, first, second, done } = await twoSearches();

      finish(first);
      await settle();
      expect(search.getState()).toMatchObject({ loading: true, query: '', searched: false, hits: [], pending: 0, error: null });

      second.resolve(json(200, searchBody([hitOf('new', UNKNOWN)])));
      await done;
      expect(search.getState()).toMatchObject({ loading: false, query: 'two', hits: [hitOf('new', UNKNOWN)], error: null });
    });
  });

  describe('該当箇所の本文(範囲と分け方)', () => {
    it('F-003/AC-52 選ぶと、先頭のファイルの本文の、range の前後 300 字を revision つきで 1 回要求し、before・text・after に分ける。候補は変わらない', async () => {
      const full = filler(2000);
      const { search, target, textCalls } = await opened([hitOf('a', known('ordinal', 700, 50))], (call) => documentText(call, full));
      const { hits } = search.getState();

      await search.select(target(0));

      expect(textCalls()).toHaveLength(1);
      const call = at(textCalls(), 0);
      expect(call.input.startsWith(`${BASE_URL}/api/documents/id-a/text?`)).toBe(true);
      expect(rangeOf(call)).toEqual({ start: '400', length: '650', revision: 'rev-a' });
      expect(textPassage(search.getState().passage)).toEqual({
        before: full.slice(400, 700),
        text: full.slice(700, 750),
        after: full.slice(750, 1050),
      });
      expect(search.getState().selected).toEqual(target(0));
      expect(search.getState().hits).toBe(hits);
    });

    it('F-003/AC-52 本文が届くまで、selected は選んだ対象で、passage は loading。候補は残り、検索の loading は false', async () => {
      const gate = deferred<Response>();
      const { search, target } = await opened([hitOf('a', known('ordinal', 0, 2))], () => gate.promise);
      const { hits } = search.getState();

      const running = search.select(target(0));
      await settle();

      expect(search.getState()).toMatchObject({ selected: target(0), passage: { status: 'loading' }, loading: false });
      expect(search.getState().hits).toBe(hits);

      gate.resolve(json(200, { id: 'id-a', name: 'a', path: 'a', revision: 'rev-a', status: 'ok', totalCharacters: 3, start: 0, text: 'abc' }));
      await running;
      expect(search.getState().passage).toEqual({ status: 'text', before: '', text: 'ab', after: 'c' });
    });

    it.each([
      { label: '先頭', start: 0, length: 5 },
      { label: '先頭から 120 字', start: 120, length: 5 },
      { label: '先頭からちょうど 300 字', start: 300, length: 5 },
    ])('F-003/AC-52 場所が文書の$labelのとき、始まりは 0 で、後ろの 300 字までを要求する', async ({ start: first, length }) => {
      const full = filler(1000);
      const { search, target, textCalls } = await opened([hitOf('a', known('ordinal', first, length))], (call) => documentText(call, full));

      await search.select(target(0));

      expect(rangeOf(at(textCalls(), 0))).toMatchObject({ start: '0', length: String(first + length + 300) });
      expect(textPassage(search.getState().passage)).toEqual({
        before: full.slice(0, first),
        text: full.slice(first, first + length),
        after: full.slice(first + length, first + length + 300),
      });
    });

    it('F-003/AC-52 文書の終わりに近い場所では、after は残りの字だけになる', async () => {
      const full = filler(420);
      const { search, target } = await opened([hitOf('a', known('ordinal', 400, 10))], (call) => documentText(call, full));

      await search.select(target(0));

      expect(textPassage(search.getState().passage)).toEqual({ before: full.slice(100, 400), text: full.slice(400, 410), after: full.slice(410) });
    });

    it('F-003/AC-52 サロゲートペアの字(絵文字・𠮷)も 1 字と数えて分け、字の途中で切らない', async () => {
      const before = '\u{1F363}'.repeat(350);
      const text = 'a\u{20BB7}\u{1F600}b';
      const after = '\u{1F37A}x'.repeat(200);
      const { search, target, textCalls } = await opened([hitOf('a', known('ordinal', 350, 4))], (call) =>
        documentText(call, `${before}${text}${after}`),
      );

      await search.select(target(0));

      expect(rangeOf(at(textCalls(), 0))).toMatchObject({ start: '50', length: '604' });
      expect(textPassage(search.getState().passage)).toEqual({ before: '\u{1F363}'.repeat(300), text, after: '\u{1F37A}x'.repeat(150) });
    });

    it('F-003/AC-52 付記を選ぶと、候補の場所ではなく、付記の場所の本文を要求する', async () => {
      const full = filler(3000);
      const note: SearchNote = { code: 'glyph-remaining', message: 'zzq', location: known('ordinal', 2000, 3) };
      const { search, textCalls } = await opened([hitOf('a', known('ordinal', 500, 10), [note])], (call) => documentText(call, full));
      const hit = at(search.getState().hits, 0);
      const target: SearchTarget = { hit, note: at(hit.notes, 0) };

      await search.select(target);

      expect(textCalls()).toHaveLength(1);
      expect(rangeOf(at(textCalls(), 0))).toEqual({ start: '1700', length: '603', revision: 'rev-a' });
      expect(textPassage(search.getState().passage).text).toBe(full.slice(2000, 2003));
      expect(search.getState().selected).toEqual(target);
    });

    it('F-003/AC-52 id と revision の記号と日本語は、エスケープして送る', async () => {
      const id = 'id/1 ?#あ';
      const revision = 'r&v=1+2 版';
      const hit: SearchHit = { ...hitOf('a', known('ordinal', 0, 1)), revision, files: [{ id, name: 'a', path: 'a' }] };
      const { search, target, textCalls } = await opened([hit], (call) => documentText(call, 'ab'));

      await search.select(target(0));

      expect(textCalls()).toHaveLength(1);
      expect(at(textCalls(), 0).url.pathname).toBe(`/api/documents/${encodeURIComponent(id)}/text`);
      expect(rangeOf(at(textCalls(), 0)).revision).toBe(revision);
      expect(search.getState().passage?.status).toBe('text');
    });
  });

  describe('本文を要求しない対象', () => {
    it.each(['page-box', 'image-quad'])('F-003/AC-52 最初の位置が %s なら、本文を要求せず、passage は original', async (kind) => {
      const { search, target, fake } = await opened([hitOf('a', known(kind, 10, 5))], () => refused());

      await search.select(target(0));

      expect(fake.calls).toHaveLength(1);
      expect(search.getState()).toMatchObject({ selected: target(0), passage: { status: 'original' } });
    });

    it('F-003/AC-52 場所が unknown の候補を選んでも、要求を送らず、いまの選択と状態を変えない', async () => {
      const { search, target, fake } = await opened([hitOf('a', known('page-box', 0, 5)), hitOf('b', UNKNOWN)], () => refused());
      await search.select(target(0));
      const before = search.getState();

      await expect(search.select(target(1))).resolves.toBeUndefined();

      expect(fake.calls).toHaveLength(1);
      expect(search.getState()).toEqual(before);
    });

    it('F-003/AC-52 候補の場所が分かっていても、場所が unknown の付記を選んだときは何もしない', async () => {
      const note: SearchNote = { code: 'unreadable', message: 'zzq', location: UNKNOWN };
      const { search, fake } = await opened([hitOf('a', known('ordinal', 0, 5), [note])], () => refused());
      const hit = at(search.getState().hits, 0);

      await search.select({ hit, note: at(hit.notes, 0) });

      expect(fake.calls).toHaveLength(1);
      expect(search.getState()).toMatchObject({ selected: null, passage: null });
    });
  });

  describe('大きすぎる範囲のやり直し', () => {
    it.each([
      { label: '文書の途中', first: 1000, start: '700', length: '1300', beforeFrom: 700 },
      { label: '文書の先頭の近く', first: 40, start: '0', length: '1040', beforeFrom: 0 },
    ])('F-003/AC-52 text-too-large なら、前の 300 字までと range の先頭の 1,000 字だけを、もう 1 回要求する($label)', async (example) => {
      const full = `${'\u{1F363}'.repeat(500)}${filler(30_000)}`;
      const points = [...full];
      const { search, target, textCalls } = await opened([hitOf('a', known('ordinal', example.first, 25_000))], (call, index) =>
        index === 0 ? failure(413, 'text-too-large') : documentText(call, full),
      );

      await search.select(target(0));

      expect(textCalls()).toHaveLength(2);
      const retry = at(textCalls(), 1);
      expect(retry.url.pathname).toBe('/api/documents/id-a/text');
      expect(rangeOf(retry)).toEqual({ start: example.start, length: example.length, revision: 'rev-a' });
      expect(textPassage(search.getState().passage)).toEqual({
        before: points.slice(example.beforeFrom, example.first).join(''),
        text: points.slice(example.first, example.first + 1000).join(''),
        after: '',
      });
    });

    it('F-003/AC-52 やり直しも text-too-large なら、3 回目は要求せず、passage は error', async () => {
      const { search, target, textCalls } = await opened([hitOf('a', known('ordinal', 0, 25_000))], () => failure(413, 'text-too-large'));

      await search.select(target(0));

      expect(textCalls()).toHaveLength(2);
      expect(search.getState().passage).toEqual({ status: 'error', code: 'text-too-large' });
    });

    it('F-003/AC-49 やり直しの間に内容が変わったら、passage は changed', async () => {
      const { search, target } = await opened([hitOf('a', known('ordinal', 0, 25_000))], (_call, index) =>
        index === 0 ? failure(413, 'text-too-large') : failure(409, 'changed'),
      );

      await search.select(target(0));

      expect(search.getState().passage).toEqual({ status: 'changed' });
    });
  });

  describe('該当箇所を出せないとき', () => {
    it.each<[string, string, () => Answer, Passage]>([
      ['F-003/AC-49', '409(changed)', () => failure(409, 'changed'), { status: 'changed' }],
      ['F-003/AC-49', '404(not-found)', () => failure(404, 'not-found'), { status: 'missing' }],
      ['F-003/AC-52', '409(not-ready)', () => failure(409, 'not-ready'), { status: 'error', code: 'not-ready' }],
      ['F-003/AC-52', '409(no-text)', () => failure(409, 'no-text'), { status: 'error', code: 'no-text' }],
      ['F-003/AC-52', '503(search-unavailable)', () => failure(503, 'search-unavailable'), { status: 'error', code: 'search-unavailable' }],
      ['F-003/AC-52', '接続の失敗', refused, { status: 'error', code: 'network' }],
      ['F-003/AC-52', '本文が JSON でない 502', () => plain(502, 'Bad Gateway'), { status: 'error', code: 'invalid-response' }],
    ])('%s 本文の要求が %s のとき、passage にその状態が入り、選択・候補・検索の誤りは変わらない', async (_ac, _label, respond, passage) => {
      const { search, target, textCalls } = await opened([hitOf('a', known('ordinal', 0, 5))], respond);
      const { hits } = search.getState();

      await expect(search.select(target(0))).resolves.toBeUndefined();

      expect(textCalls()).toHaveLength(1);
      expect(search.getState()).toMatchObject({ selected: target(0), passage, error: null, loading: false });
      expect(search.getState().hits).toBe(hits);
    });
  });

  describe('遅れて届いた本文を捨てる', () => {
    const HITS = [hitOf('a', known('ordinal', 0, 2)), hitOf('b', known('ordinal', 0, 2)), hitOf('p', known('page-box', 0, 2))];

    interface Racing extends Opened {
      readonly gates: ReadonlyMap<string, Deferred<Response>>;
      finish(id: string, text: string): void;
    }

    /** The text of every document waits until the test finishes it. */
    async function racing(): Promise<Racing> {
      const gates = new Map(['id-a', 'id-b'].map((id) => [id, deferred<Response>()]));
      const base = await opened(HITS, (call) => gates.get(documentIdOf(call))?.promise ?? refused());
      return {
        ...base,
        gates,
        finish: (id, text) =>
          gates.get(id)?.resolve(json(200, { id, name: id, path: id, revision: 'r', status: 'ok', totalCharacters: 2, start: 0, text })),
      };
    }

    it('F-003/AC-52 別の対象を続けて選んだら、前の本文が後に届いても、最後に選んだものの本文が残る', async () => {
      const { search, target, finish } = await racing();
      const done = Promise.all([search.select(target(0)), search.select(target(1))]);
      await settle();

      finish('id-b', 'BB');
      await settle();
      finish('id-a', 'AA');
      await done;

      expect(search.getState()).toMatchObject({ selected: target(1), passage: { status: 'text', text: 'BB' } });
    });

    it('F-003/AC-52 前の本文が先に届いても入れず、最後に選んだものが届くまで loading のまま', async () => {
      const { search, target, finish } = await racing();
      const done = Promise.all([search.select(target(0)), search.select(target(1))]);
      await settle();

      finish('id-a', 'AA');
      await settle();
      expect(search.getState()).toMatchObject({ selected: target(1), passage: { status: 'loading' } });

      finish('id-b', 'BB');
      await done;
      expect(search.getState().passage).toMatchObject({ status: 'text', text: 'BB' });
    });

    it('F-003/AC-49 前に選んだものの changed が後に届いても、最後に選んだものの本文は変わらない', async () => {
      const { search, target, finish, gates } = await racing();
      const done = Promise.all([search.select(target(0)), search.select(target(1))]);
      finish('id-b', 'BB');
      await settle();

      gates.get('id-a')?.resolve(failure(409, 'changed'));
      await done;

      expect(search.getState()).toMatchObject({ selected: target(1), passage: { status: 'text', text: 'BB' } });
    });

    it('F-003/AC-52 本文を待つ間に、本文の要らない対象(page-box)を選んだら、前の本文は入らない', async () => {
      const { search, target, finish } = await racing();
      const first = search.select(target(0));
      await search.select(target(2));

      finish('id-a', 'AA');
      await first;

      expect(search.getState()).toMatchObject({ selected: target(2), passage: { status: 'original' } });
    });

    it('F-003/AC-52 clearSelection は選択と passage だけを null にし、後から届いた本文は捨てる', async () => {
      const { search, target, finish } = await racing();
      const { hits } = search.getState();
      const first = search.select(target(0));
      await settle();

      search.clearSelection();
      expect(search.getState()).toMatchObject({ selected: null, passage: null, searched: true, query: 'zzq' });
      finish('id-a', 'AA');
      await first;

      expect(search.getState()).toMatchObject({ selected: null, passage: null });
      expect(search.getState().hits).toBe(hits);
    });

    it('F-003/AC-52 検索し直した後に届いた本文は捨てる', async () => {
      const { search, target, finish } = await racing();
      const first = search.select(target(0));
      await settle();

      await search.search('again');
      finish('id-a', 'AA');
      await first;

      expect(search.getState()).toMatchObject({ query: 'again', selected: null, passage: null });
    });

    it('F-003/AC-52 大きすぎてやり直した本文が、別の対象を選んだ後に届いても捨てる', async () => {
      const retry = deferred<Response>();
      const { search, target, textCalls } = await opened(
        [hitOf('a', known('ordinal', 0, 25_000)), hitOf('b', known('ordinal', 0, 2))],
        (call, index) => {
          if (documentIdOf(call) === 'id-b') return documentText(call, 'BB');
          return index === 0 ? failure(413, 'text-too-large') : retry.promise;
        },
      );
      const first = search.select(target(0));
      await vi.waitFor(() => expect(textCalls()).toHaveLength(2));

      await search.select(target(1));
      retry.resolve(json(200, { id: 'id-a', name: 'a', path: 'a', revision: 'r', status: 'ok', totalCharacters: 2, start: 0, text: 'AA' }));
      await first;

      expect(search.getState()).toMatchObject({ selected: target(1), passage: { status: 'text', text: 'BB' } });
    });
  });

  describe('原本の URL と表示の記録', () => {
    const TRICKY: SearchHit = {
      ...hitOf('a', known('page-box', 0, 2)),
      revision: 'r&v=1+2 版',
      files: [
        { id: 'id/1 ?#あ', name: 'a', path: 'a' },
        { id: 'id-2', name: 'b', path: 'b' },
      ],
    };

    it.each([BASE_URL, '/filetto'])('F-003/AC-52 contentUrl は、%s の下の、先頭のファイルの原本の URL を revision つきで返し、要求は送らない', async (baseUrl) => {
      const fake = fakeFetch(() => refused());

      const url = makeSearch(fake, baseUrl).contentUrl({ hit: TRICKY });

      expect(url.startsWith(`${baseUrl}/api/documents/${encodeURIComponent('id/1 ?#あ')}/content?`)).toBe(true);
      expect([...new URL(url, 'http://base.test').searchParams]).toEqual([['revision', 'r&v=1+2 版']]);
      expect(fake.calls).toEqual([]);
    });

    it('F-003/AC-52 reportShown は、先頭のファイルの views へ本文なしの POST を 1 回送り、204 で状態を変えない', async () => {
      const { search, target, fake } = await opened([TRICKY], () => new Response(null, { status: 204 }));
      await search.select(target(0));
      const before = search.getState();

      await expect(search.reportShown(target(0))).resolves.toBeUndefined();

      expect(fake.calls).toHaveLength(2);
      const call = at(fake.calls, 1);
      expect(call.method).toBe('POST');
      expect(call.input).toBe(`${BASE_URL}/api/documents/${encodeURIComponent('id/1 ?#あ')}/views`);
      expect(call.body).toBeUndefined();
      expect(search.getState()).toEqual(before);
    });

    it.each<[string, () => Answer]>([
      ['404', () => failure(404, 'not-found')],
      ['503', () => failure(503, 'search-unavailable')],
      ['接続の失敗', refused],
    ])('F-003/AC-52 reportShown は、%s でも解決し、状態を変えない', async (_label, respond) => {
      const { search, target, fake } = await opened([TRICKY], respond);
      await search.select(target(0));
      const before = search.getState();

      await expect(search.reportShown(target(0))).resolves.toBeUndefined();

      expect(fake.calls).toHaveLength(2);
      expect(search.getState()).toEqual(before);
    });
  });

  describe('該当箇所を選ぶボタンの属性(getTargetProps)', () => {
    it('F-003/AC-52 場所が分かる対象では、押せるボタンの属性だけを返し、onClick でその対象を選ぶ', async () => {
      const { search, target } = await opened([hitOf('a', known('ordinal', 0, 2))], (call) => documentText(call, 'abc'));

      const props = search.getTargetProps(target(0));
      expect(props).toEqual({
        type: 'button',
        disabled: false,
        'aria-disabled': false,
        'aria-pressed': false,
        onClick: expect.any(Function) as unknown,
      });

      props.onClick();
      await vi.waitFor(() => expect(search.getState().passage).toEqual({ status: 'text', before: '', text: 'ab', after: 'c' }));
      expect(search.getState().selected).toEqual(target(0));
    });

    it('F-003/AC-52 場所が unknown の対象では disabled と aria-disabled が true で、onClick は何もしない', async () => {
      const note: SearchNote = { code: 'unreadable', message: 'zzq', location: UNKNOWN };
      const { search, fake } = await opened([hitOf('a', UNKNOWN), hitOf('b', known('ordinal', 0, 2), [note])], () => refused());
      const [first, second] = [at(search.getState().hits, 0), at(search.getState().hits, 1)];
      const before = search.getState();

      for (const target of [{ hit: first }, { hit: second, note: at(second.notes, 0) }]) {
        const props = search.getTargetProps(target);
        expect(props).toMatchObject({ type: 'button', disabled: true, 'aria-disabled': true, 'aria-pressed': false });
        props.onClick();
      }
      await settle();

      expect(fake.calls).toHaveLength(1);
      expect(search.getState()).toEqual(before);
    });

    it('F-003/AC-52 aria-pressed は、いま選んでいる、同じ候補で同じ付記の対象だけが true。clearSelection の後は false', async () => {
      const notes: SearchNote[] = [
        { code: 'glyph-remaining', message: 'zzq 1', location: known('page-box', 1, 2) },
        { code: 'glyph-remaining', message: 'zzq 2', location: known('page-box', 5, 2) },
      ];
      const { search } = await opened([hitOf('a', known('page-box', 0, 9), notes), hitOf('b', known('page-box', 0, 9))], () => refused());
      const [a, b] = [at(search.getState().hits, 0), at(search.getState().hits, 1)];
      const pressed = (): boolean[] =>
        [{ hit: a }, { hit: a, note: at(a.notes, 0) }, { hit: a, note: at(a.notes, 1) }, { hit: b }].map(
          (target) => search.getTargetProps(target)['aria-pressed'],
        );
      expect(pressed()).toEqual([false, false, false, false]);

      await search.select({ hit: a });
      expect(pressed()).toEqual([true, false, false, false]);

      await search.select({ hit: a, note: at(a.notes, 1) });
      expect(pressed()).toEqual([false, false, true, false]);

      await search.select({ hit: b });
      expect(pressed()).toEqual([false, false, false, true]);

      search.clearSelection();
      expect(pressed()).toEqual([false, false, false, false]);
    });
  });

  describe('購読とアダプタ', () => {
    it('F-003/AC-52 状態が変わるたびに購読者へ新しい状態を渡し、解除の後は呼ばない。変わらない間 getState は同じ参照を返す', async () => {
      const search = makeSearch(fakeFetch((call) => (isSearch(call) ? json(200, searchBody([hitOf('a', known('ordinal', 0, 1))])) : documentText(call, 'ab'))));
      const seen: DocumentSearchState[] = [];
      const initial = search.getState();
      expect(search.getState()).toBe(initial);
      const unsubscribe = search.subscribe((state: DocumentSearchState) => seen.push(state));

      await search.search('one');
      expect(seen.some((state) => state.loading)).toBe(true);
      expect(seen.at(-1)).toBe(search.getState());
      expect(search.getState()).not.toBe(initial);

      await search.select({ hit: at(search.getState().hits, 0) });
      expect(seen.some((state) => state.passage?.status === 'loading')).toBe(true);
      expect(seen.at(-1)).toBe(search.getState());
      expect(seen.at(-1)?.passage?.status).toBe('text');

      unsubscribe();
      const count = seen.length;
      search.clearSelection();
      await search.search('two');
      expect(seen).toHaveLength(count);
    });

    it('F-003/AC-52 React・Vue・Svelte・DOM のアダプタが、検索の前後の状態を読める', async () => {
      const { search, target } = await opened([hitOf('a', known('page-box', 0, 1))], () => refused());
      const View = () => createElement('p', null, useReactStore(search).query);
      const dom: string[] = [];
      const svelte: string[] = [];
      const stops = [
        bind(search, (state) => dom.push(state.query)),
        toReadable(search).subscribe((state) => svelte.push(state.query)),
      ];
      const scope = effectScope();
      const vue = scope.run(() => useVueFiletto(search));
      if (vue === undefined) throw new Error('the effect scope must run');
      try {
        expect([renderToString(createElement(View)), vue.state.query, dom.at(-1), svelte.at(-1)]).toEqual(['<p>zzq</p>', 'zzq', 'zzq', 'zzq']);

        await vue.search('next');
        expect([renderToString(createElement(View)), vue.state.query, dom.at(-1), svelte.at(-1)]).toEqual(['<p>next</p>', 'next', 'next', 'next']);

        await vue.select(target(0));
        expect(vue.getTargetProps(target(0))).toMatchObject({ type: 'button', 'aria-pressed': true });
      } finally {
        scope.stop();
        for (const stop of stops) stop();
      }
    });
  });

  describe('実物のサーバーへつなぐ', () => {
    const OLD = new Date('2026-01-02T03:04:05.000Z');
    const LATER = new Date('2026-02-03T04:05:06.000Z');
    const TEXT_LIMIT = 1500;

    let tempRoot: string;
    let sourceDir: string;
    let running: Running | undefined;
    let documents: Map<string, readonly Segment[]>;

    /** Puts a file; the fake extractor returns `texts` as its paragraphs. */
    function put(name: string, texts: readonly string[], modifiedAt = OLD): void {
      const content = `${name} ${modifiedAt.toISOString()}`;
      documents.set(
        content,
        texts.map((text, index) => ({ text, position: { kind: 'ordinal', index } })),
      );
      fs.writeFileSync(path.join(sourceDir, name), content);
      fs.utimesSync(path.join(sourceDir, name), modifiedAt, modifiedAt);
    }

    async function connect(scanIntervalMs: number): Promise<{ search: DocumentSearch; server: Running; statuses: string[] }> {
      const stderr: string[] = [];
      const result = await start({
        env: {
          FILETTO_SOURCE_PATH: sourceDir,
          FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
          FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
          FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
          FILETTO_TEXT_LIMIT_CHARACTERS: String(TEXT_LIMIT),
        },
        stderr: { write: (chunk: string) => stderr.push(chunk) },
        listen: false,
        ingestion: {
          scanIntervalMs,
          parts: {
            openExtractor: () => ({
              versions: { extractor: 'fake 1' },
              extract: async ({ content }) => ({
                status: 'ok',
                segments: documents.get(Buffer.from(content).toString('utf8')) ?? [],
                usedOcr: false,
                durationMs: 1,
              }),
              close: async () => undefined,
            }),
            ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
            openTokenizer: async () => ({
              versions: { tokenizer: 'words 1' },
              tokens: (text) =>
                text
                  .toLowerCase()
                  .split(/[^\p{L}\p{N}]+/u)
                  .filter((word) => word !== ''),
            }),
          },
        },
      });
      if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
      const server = result.running;
      running = server;
      await server.ingestion?.settled();
      const statuses: string[] = [];
      const fetch: FetchLike = async (input, init) => {
        const response = await server.handle(new Request(input, init));
        statuses.push(`${init?.method ?? 'GET'} ${new URL(input).pathname.split('/').at(-1) ?? ''} ${response.status}`);
        return response;
      };
      return { search: createFilettoClient({ baseUrl: 'http://localhost', fetch }).createDocumentSearch(), server, statuses };
    }

    beforeEach(() => {
      tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-core-search-')));
      sourceDir = path.join(tempRoot, 'source');
      fs.mkdirSync(sourceDir);
      documents = new Map();
      running = undefined;
    });

    afterEach(async () => {
      try {
        await running?.close();
      } catch {
        // cleanup only
      }
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }, SERVER_TIMEOUT_MS);

    it(
      'F-003/AC-52 検索から該当箇所の本文・原本・表示の記録までが通り、大きすぎる段落は先頭の 1,000 字を出す',
      async () => {
        // Many short paragraphs, so that the chunk that matches covers only the middle of the document
        const paragraphs = Array.from({ length: 41 }, (_, index) => `${index} ${'\u{1F363}\u{20BB7}あ'.repeat(15)}`);
        const middle = 'apple \u{20BB7}\u{1F600} pie';
        paragraphs[20] = middle;
        put('a.txt', paragraphs);
        put('long.txt', ['preface', `cherry ${'いろはにほへと'.repeat(400)}`]);
        const { search, server, statuses } = await connect(3_600_000);

        await search.search('apple');

        expect(search.getState()).toMatchObject({ error: null, mode: 'text-only', pending: 0, failed: 0 });
        const hit = at(search.getState().hits, 0);
        const target: SearchTarget = { hit };
        if (hit.location.status !== 'known') throw new Error('the location of the hit must be known');
        const { range } = hit.location;
        const whole = [...paragraphs.join('\n')];
        // The range must lie in the middle, or the checks below would not see `before` and `after`
        expect(range.start).toBeGreaterThan(300);
        expect(range.start + range.length + 300).toBeLessThan(whole.length);

        await search.select(target);

        const passage = textPassage(search.getState().passage);
        expect(passage).toEqual({
          before: whole.slice(range.start - 300, range.start).join(''),
          text: whole.slice(range.start, range.start + range.length).join(''),
          after: whole.slice(range.start + range.length, range.start + range.length + 300).join(''),
        });
        expect(passage.text).toContain(middle);

        const original = await server.handle(new Request(search.contentUrl(target)));
        expect(original.status).toBe(200);
        expect(Buffer.from(await original.arrayBuffer())).toEqual(fs.readFileSync(path.join(sourceDir, 'a.txt')));

        await search.reportShown(target);
        expect(statuses.at(-1)).toBe('POST views 204');

        await search.search('cherry');
        const longHit = search.getState().hits.find((candidate) => candidate.text.includes('cherry'));
        if (longHit === undefined) throw new Error('the long document must be a hit');
        await search.select({ hit: longHit });

        expect(statuses.slice(-2)).toEqual(['GET text 413', 'GET text 200']);
        const cut = textPassage(search.getState().passage);
        expect([...cut.text]).toHaveLength(1000);
        expect(cut.text.startsWith('cherry ') || cut.text.startsWith('preface\ncherry ')).toBe(true);
        expect(cut.after).toBe('');
      },
      SERVER_TIMEOUT_MS,
    );

    it(
      'F-003/AC-49 候補を返した後に、内容が変わったファイルでは changed、無くなったファイルでは missing になる',
      async () => {
        put('changed.txt', ['apple one']);
        put('gone.txt', ['apple two']);
        const { search, server } = await connect(20);
        await search.search('apple');
        const targetOf = (name: string): SearchTarget => {
          const hit = search.getState().hits.find((candidate) => candidate.files[0]?.name === name);
          if (hit === undefined) throw new Error(`${name} must be a hit`);
          return { hit };
        };

        put('changed.txt', ['banana'], LATER);
        // Until the next scan has read the new content, the server answers with the old text or not-ready
        await vi.waitFor(
          async () => {
            await search.select(targetOf('changed.txt'));
            expect(search.getState().passage).toEqual({ status: 'changed' });
          },
          { timeout: 10_000, interval: 20 },
        );

        const removed = await server.handle(new Request('http://localhost/api/files?path=gone.txt', { method: 'DELETE' }));
        expect(removed.status).toBe(200);
        await search.select(targetOf('gone.txt'));
        expect(search.getState().passage).toEqual({ status: 'missing' });
        expect(search.getState().hits).toHaveLength(2);
      },
      SERVER_TIMEOUT_MS,
    );
  });
});
