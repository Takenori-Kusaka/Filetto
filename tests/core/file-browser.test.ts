import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type {
  FileBrowser,
  FileBrowserState,
  FileEntry,
  FilettoClientOptions,
} from '../../packages/core/src/index.js';
import { createApp } from '../../src/api/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;
type FetchInit = Parameters<FetchLike>[1];

interface FetchCall {
  readonly input: string;
  readonly init: FetchInit;
}

interface FakeFetch {
  readonly fetch: FetchLike;
  readonly calls: FetchCall[];
}

type Responder = (requestedPath: string, index: number) => Response | Promise<Response>;

const CORE_SRC = path.resolve(import.meta.dirname, '..', '..', 'packages', 'core', 'src');
const STATE_KEYS = ['entries', 'error', 'loading', 'path', 'selectedPath'];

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

function parse(input: string): URL {
  return new URL(input, 'http://base.test');
}

/** The value of the query `path` of a recorded call (a missing query reads as the root). */
function requestedPath(input: string): string {
  return parse(input).searchParams.get('path') ?? '';
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain' } });
}

function entriesFor(directory: string): FileEntry[] {
  const prefix = directory === '' ? '' : `${directory}/`;
  return [
    { name: 'a.txt', path: `${prefix}a.txt`, kind: 'file', size: 12, modifiedAt: '2026-01-01T00:00:00.000Z' },
    { name: 'sub', path: `${prefix}sub`, kind: 'directory', size: 0, modifiedAt: '2026-01-02T00:00:00.000Z' },
  ];
}

function listing(directory: string): Response {
  return json(200, { path: directory, entries: entriesFor(directory) });
}

function failure(status: number, code: string): Response {
  return json(status, { error: { code, message: `zzq message for ${code}` } });
}

/** A fetch that records every call; by default it answers with the listing of the requested path. */
function fakeFetch(responder: Responder = (requested) => listing(requested)): FakeFetch {
  const calls: FetchCall[] = [];
  const fetch: FetchLike = (input, init) => {
    const index = calls.length;
    calls.push({ input, init });
    try {
      return Promise.resolve(responder(requestedPath(input), index));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return { fetch, calls };
}

function makeBrowser(fake: FakeFetch, baseUrl = ''): FileBrowser {
  return createFilettoClient({ baseUrl, fetch: fake.fetch }).createFileBrowser();
}

/** Answers `listing` for the paths in `ok`, and `otherwise()` for the rest. */
function okOnly(ok: readonly string[], otherwise: () => Response | Promise<Response>): Responder {
  return (requested) => (ok.includes(requested) ? listing(requested) : otherwise());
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

describe('見た目を持たないコアのファイルブラウザ(createFilettoClient・createFileBrowser)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('[1] 作った直後', () => {
    it('F-004/AC-2 作った直後の状態は、ルート・空の一覧・読み込み中でない・誤りなし・選択なしで、fetch をまだ呼んでいない', async () => {
      const fake = fakeFetch();

      const browser = makeBrowser(fake);
      await settle();

      expect(browser.getState()).toEqual({ path: '', entries: [], loading: false, error: null, selectedPath: null });
      expect(fake.calls).toHaveLength(0);
    });
  });

  describe('[2] navigate の要求', () => {
    it("F-004/AC-2 navigate('docs') は fetch を 1 回呼び、URL は <baseUrl>/api/files?path=docs で、メソッドは GET", async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake, 'http://localhost:8787');

      await browser.navigate('docs');

      expect(fake.calls).toHaveLength(1);
      const call = at(fake.calls, 0);
      expect(call.input).toBe('http://localhost:8787/api/files?path=docs');
      expect(call.init === undefined || call.init.method === 'GET').toBe(true);
    });

    it('F-004/AC-2 クエリの値は URL エンコードされ、new URL で読み戻すと元の文字列になる', async () => {
      const target = '日本語 フォルダ/a&b';
      const fake = fakeFetch();
      const browser = makeBrowser(fake, 'http://localhost:8787');

      await browser.navigate(target);

      expect(fake.calls).toHaveLength(1);
      const url = new URL(at(fake.calls, 0).input);
      expect(url.origin).toBe('http://localhost:8787');
      expect(url.pathname).toBe('/api/files');
      expect(url.searchParams.getAll('path')).toEqual([target]);
    });
  });

  describe('[3] navigate が解決した後の状態', () => {
    it('F-004/AC-2 path は応答の path、entries は応答の entries、loading は false、error は null', async () => {
      const entries: FileEntry[] = [
        { name: 'guide.md', path: 'docs/guide.md', kind: 'file', size: 8, modifiedAt: '2026-02-03T04:05:06.000Z' },
        { name: 'img', path: 'docs/img', kind: 'directory', size: 0, modifiedAt: '2026-02-04T00:00:00.000Z' },
      ];
      // The path of the response differs from the requested one on purpose: the state takes the response.
      const fake = fakeFetch(() => json(200, { path: 'docs', entries }));
      const browser = makeBrowser(fake);

      await browser.navigate('docs/');

      const state = browser.getState();
      expect(state.path).toBe('docs');
      expect(state.entries).toEqual(entries);
      expect(state.loading).toBe(false);
      expect(state.error).toBeNull();
    });
  });

  describe('[4] 取得の間は読み込み中', () => {
    it('F-004/AC-2 fetch が保留の間は購読者が loading: true で 1 回呼ばれ、解決すると loading: false で呼ばれる', async () => {
      const gate = deferred<Response>();
      const fake = fakeFetch(() => gate.promise);
      const browser = makeBrowser(fake);
      const seen: FileBrowserState[] = [];
      browser.subscribe((state) => {
        seen.push(state);
      });

      const pending = browser.navigate('docs');
      await settle();

      expect(seen).toHaveLength(1);
      expect(at(seen, 0).loading).toBe(true);
      expect(browser.getState().loading).toBe(true);

      gate.resolve(listing('docs'));
      await pending;

      expect(seen.length).toBeGreaterThan(1);
      expect(last(seen).loading).toBe(false);
      expect(browser.getState().loading).toBe(false);
    });
  });

  describe('[5] 購読', () => {
    it('F-004/AC-2 listener は、状態が変わるたびに、getState() と同じ参照の新しい状態を引数に呼ばれる', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      const initial = browser.getState();
      const seen: FileBrowserState[] = [];
      const sameAsGetState: boolean[] = [];
      browser.subscribe((state) => {
        seen.push(state);
        sameAsGetState.push(Object.is(state, browser.getState()));
      });

      await browser.navigate('docs');
      const afterNavigate = seen.length;
      browser.select('docs/a.txt');

      expect(afterNavigate).toBeGreaterThan(0);
      expect(seen.length).toBe(afterNavigate + 1);
      expect(sameAsGetState.every((same) => same)).toBe(true);
      expect(Object.is(at(seen, 0), initial)).toBe(false);
      expect(Object.is(last(seen), browser.getState())).toBe(true);
    });

    it('F-004/AC-2 subscribe の戻り値の関数を呼ぶと、以後は呼ばれない', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      let count = 0;
      const unsubscribe = browser.subscribe(() => {
        count += 1;
      });
      await browser.navigate('docs');
      const before = count;
      expect(before).toBeGreaterThan(0);

      unsubscribe();
      await browser.navigate('docs/sub');
      browser.select('docs/sub/a.txt');
      await settle();

      expect(count).toBe(before);
    });

    it('F-004/AC-2 listener を 2 つ登録すると両方が呼ばれる', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      let first = 0;
      let second = 0;
      browser.subscribe(() => {
        first += 1;
      });
      browser.subscribe(() => {
        second += 1;
      });

      await browser.navigate('docs');

      expect(first).toBeGreaterThan(0);
      expect(second).toBe(first);
    });

    it('F-004/AC-2 片方の listener が例外を投げても、もう片方は呼ばれ、navigate の Promise は解決する', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      const before: FileBrowserState[] = [];
      const after: FileBrowserState[] = [];
      browser.subscribe((state) => {
        before.push(state);
      });
      browser.subscribe(() => {
        throw new Error('the listener is broken (zzq)');
      });
      browser.subscribe((state) => {
        after.push(state);
      });

      await expect(browser.navigate('docs')).resolves.toBeUndefined();

      expect(before.length).toBeGreaterThan(0);
      expect(after.length).toBe(before.length);
      expect(Object.is(last(after), browser.getState())).toBe(true);
      expect(browser.getState().path).toBe('docs');
    });
  });

  describe('[6] 状態の参照', () => {
    it('F-004/AC-2 状態が変わらない間、getState() は同じ参照を返す', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);

      expect(Object.is(browser.getState(), browser.getState())).toBe(true);

      await browser.navigate('docs');

      expect(Object.is(browser.getState(), browser.getState())).toBe(true);
    });

    it('F-004/AC-2 状態が変わると別の参照になり、前に受け取った状態のオブジェクトは書き換わらない', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      const initial = browser.getState();
      const initialCopy = structuredClone(initial);

      await browser.navigate('docs');
      const loaded = browser.getState();
      const loadedCopy = structuredClone(loaded);

      expect(Object.is(loaded, initial)).toBe(false);
      expect(initial).toEqual(initialCopy);

      browser.select('docs/a.txt');
      const selected = browser.getState();

      expect(Object.is(selected, loaded)).toBe(false);
      expect(loaded).toEqual(loadedCopy);

      await browser.navigate('docs/sub');

      expect(Object.is(browser.getState(), selected)).toBe(false);
      expect(loaded).toEqual(loadedCopy);
      expect(initial).toEqual(initialCopy);
    });
  });

  describe('[7] refresh と up', () => {
    it('F-004/AC-2 refresh() は、現在のパスで fetch を呼び直す', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('docs/sub');
      expect(fake.calls).toHaveLength(1);

      await browser.refresh();

      expect(fake.calls).toHaveLength(2);
      expect(parse(at(fake.calls, 1).input).pathname).toBe('/api/files');
      expect(parse(at(fake.calls, 1).input).searchParams.get('path')).toBe('docs/sub');
      expect(browser.getState().path).toBe('docs/sub');
    });

    it("F-004/AC-2 up() は、'a/b/c' に居るとき 'a/b' を取得する", async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('a/b/c');

      await browser.up();

      expect(fake.calls).toHaveLength(2);
      expect(parse(at(fake.calls, 1).input).searchParams.get('path')).toBe('a/b');
      expect(browser.getState().path).toBe('a/b');
    });

    it("F-004/AC-2 up() は、'a' に居るとき '' を取得する", async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('a');

      await browser.up();

      expect(fake.calls).toHaveLength(2);
      expect(parse(at(fake.calls, 1).input).pathname).toBe('/api/files');
      expect(requestedPath(at(fake.calls, 1).input)).toBe('');
      expect(browser.getState().path).toBe('');
    });

    it('F-004/AC-2 ルートに居るときの up() は、fetch を呼ばず、状態も変えず、解決する', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      const before = browser.getState();
      let notified = 0;
      browser.subscribe(() => {
        notified += 1;
      });

      await expect(browser.up()).resolves.toBeUndefined();
      await settle();

      expect(fake.calls).toHaveLength(0);
      expect(Object.is(browser.getState(), before)).toBe(true);
      expect(notified).toBe(0);
    });

    it('F-004/AC-2 ルートへ移動した後の up() も、fetch を呼ばず、状態を変えない', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('a');
      await browser.up();
      expect(browser.getState().path).toBe('');
      const before = browser.getState();
      const calls = fake.calls.length;

      await expect(browser.up()).resolves.toBeUndefined();
      await settle();

      expect(fake.calls).toHaveLength(calls);
      expect(Object.is(browser.getState(), before)).toBe(true);
    });
  });

  describe('[8] 選択', () => {
    it('F-004/AC-2 select は selectedPath を変えて購読者へ通知し、fetch を呼ばない。select(null) で解除する', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('docs');
      const calls = fake.calls.length;
      const seen: FileBrowserState[] = [];
      browser.subscribe((state) => {
        seen.push(state);
      });

      browser.select('docs/a.txt');

      expect(browser.getState().selectedPath).toBe('docs/a.txt');
      expect(seen).toHaveLength(1);
      expect(at(seen, 0).selectedPath).toBe('docs/a.txt');

      browser.select(null);
      await settle();

      expect(browser.getState().selectedPath).toBeNull();
      expect(seen).toHaveLength(2);
      expect(at(seen, 1).selectedPath).toBeNull();
      expect(fake.calls).toHaveLength(calls);
    });

    it('F-004/AC-2 同じ値をもう一度渡しても通知しない', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('docs');
      let notified = 0;
      browser.subscribe(() => {
        notified += 1;
      });

      browser.select(null);
      expect(notified).toBe(0);

      browser.select('docs/a.txt');
      expect(notified).toBe(1);
      browser.select('docs/a.txt');
      await settle();

      expect(notified).toBe(1);
      expect(browser.getState().selectedPath).toBe('docs/a.txt');
    });

    it('F-004/AC-2 navigate が成功すると selectedPath は null に戻る', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('docs');
      browser.select('docs/sub');
      expect(browser.getState().selectedPath).toBe('docs/sub');

      await browser.navigate('docs/sub');

      expect(browser.getState().path).toBe('docs/sub');
      expect(browser.getState().selectedPath).toBeNull();
    });
  });

  describe('[9] 状態コードが 400 以上の応答', () => {
    it.each([
      [404, 'not-found'],
      [400, 'outside-root'],
      [403, 'forbidden-origin'],
      [500, 'internal'],
    ])('F-004/AC-3 %i(%s)のとき、navigate は解決し、error に応答の code が入り、path と entries は直前の値のまま', async (status, code) => {
      const fake = fakeFetch(okOnly(['docs'], () => failure(status, code)));
      const browser = makeBrowser(fake);
      await browser.navigate('docs');
      expect(browser.getState().path).toBe('docs');

      await expect(browser.navigate('nope')).resolves.toBeUndefined();

      const state = browser.getState();
      expect(fake.calls).toHaveLength(2);
      expect(state.error).not.toBeNull();
      expect(state.error?.code).toBe(code);
      expect(state.loading).toBe(false);
      expect(state.path).toBe('docs');
      expect(state.entries).toEqual(entriesFor('docs'));
    });
  });

  describe('[10] 接続の失敗', () => {
    it("F-004/AC-3 fetch が拒否されたとき、navigate は解決し、error は code が 'network' で、path と entries は直前の値のまま", async () => {
      const fake = fakeFetch(okOnly(['docs'], () => Promise.reject(new TypeError('fetch failed'))));
      const browser = makeBrowser(fake);
      await browser.navigate('docs');

      await expect(browser.navigate('nope')).resolves.toBeUndefined();

      const state = browser.getState();
      expect(fake.calls).toHaveLength(2);
      expect(state.error?.code).toBe('network');
      expect(state.path).toBe('docs');
      expect(state.entries).toEqual(entriesFor('docs'));
    });
  });

  describe('[11] 応答が約束の形でない', () => {
    it.each<[string, () => Response]>([
      ['200 だが本文が JSON でない', () => text(200, '<html>not json</html>')],
      ['200 だが entries が配列でない', () => json(200, { path: 'nope', entries: 'zzq' })],
      ['200 だが entries が無い', () => json(200, { path: 'nope' })],
      ['404 だが本文に error.code が無い', () => json(404, { error: { message: 'zzq' } })],
      ['500 だが本文に error が無い', () => json(500, { message: 'zzq' })],
      ['502 だが本文が JSON でない', () => text(502, 'Bad Gateway')],
    ])("F-004/AC-3 %s とき、navigate は解決し、error は code が 'invalid-response' で、path と entries は直前の値のまま", async (_label, respond) => {
      const fake = fakeFetch(okOnly(['docs'], respond));
      const browser = makeBrowser(fake);
      await browser.navigate('docs');

      await expect(browser.navigate('nope')).resolves.toBeUndefined();

      const state = browser.getState();
      expect(fake.calls).toHaveLength(2);
      expect(state.error?.code).toBe('invalid-response');
      expect(state.path).toBe('docs');
      expect(state.entries).toEqual(entriesFor('docs'));
    });
  });

  describe('[12] 失敗の後', () => {
    it('F-004/AC-3 失敗の後に成功すると、error は null に戻る', async () => {
      const fake = fakeFetch(okOnly(['docs', 'docs/sub'], () => failure(404, 'not-found')));
      const browser = makeBrowser(fake);
      await browser.navigate('docs');
      await browser.navigate('nope');
      expect(browser.getState().error?.code).toBe('not-found');

      await browser.navigate('docs/sub');

      expect(browser.getState().error).toBeNull();
      expect(browser.getState().path).toBe('docs/sub');
    });

    it.each<[string, () => Response | Promise<Response>, string]>([
      ['500 の応答', () => failure(500, 'internal'), 'internal'],
      ['接続の失敗', () => Promise.reject(new TypeError('fetch failed')), 'network'],
      ['JSON でない本文', () => text(200, 'zzq'), 'invalid-response'],
    ])('F-004/AC-3 refresh() の失敗(%s)は、拒否されず error に入る', async (_label, respond, code) => {
      const fake = fakeFetch((requested, index) => (index === 0 ? listing(requested) : respond()));
      const browser = makeBrowser(fake);
      await browser.navigate('docs');

      await expect(browser.refresh()).resolves.toBeUndefined();

      expect(fake.calls).toHaveLength(2);
      expect(browser.getState().error?.code).toBe(code);
    });

    it.each<[string, () => Response | Promise<Response>, string]>([
      ['403 の応答', () => failure(403, 'forbidden-origin'), 'forbidden-origin'],
      ['接続の失敗', () => Promise.reject(new TypeError('fetch failed')), 'network'],
      ['JSON でない本文', () => text(200, 'zzq'), 'invalid-response'],
    ])('F-004/AC-3 up() の失敗(%s)は、拒否されず error に入る', async (_label, respond, code) => {
      const fake = fakeFetch((requested, index) => (index === 0 ? listing(requested) : respond()));
      const browser = makeBrowser(fake);
      await browser.navigate('a/b');

      await expect(browser.up()).resolves.toBeUndefined();

      expect(fake.calls).toHaveLength(2);
      expect(browser.getState().error?.code).toBe(code);
    });
  });

  describe('[13] 遅れて届いた古い応答', () => {
    it("F-004/AC-2 'a' の応答が 'b' の応答より後に届いても、最終の状態は 'b' のもので、どちらの Promise も解決する", async () => {
      const gateA = deferred<Response>();
      const gateB = deferred<Response>();
      const fake = fakeFetch((requested) => {
        if (requested === 'a') return gateA.promise;
        if (requested === 'b') return gateB.promise;
        throw new Error(`unexpected path ${requested}`);
      });
      const browser = makeBrowser(fake);

      const first = browser.navigate('a');
      await settle();
      const second = browser.navigate('b');
      await settle();
      expect(fake.calls.map((call) => requestedPath(call.input))).toEqual(['a', 'b']);

      gateB.resolve(listing('b'));
      await settle();
      gateA.resolve(listing('a'));

      await expect(second).resolves.toBeUndefined();
      await expect(first).resolves.toBeUndefined();
      await settle();

      const state = browser.getState();
      expect(state.path).toBe('b');
      expect(state.entries).toEqual(entriesFor('b'));
      expect(state.loading).toBe(false);
      expect(state.error).toBeNull();
    });
  });

  describe('[14] 文言を持たない(状態の形)', () => {
    it('F-004/AC-10 error のオブジェクトのキーは code だけで、応答の message を写さない', async () => {
      const fake = fakeFetch(() => failure(404, 'not-found'));
      const browser = makeBrowser(fake);

      await browser.navigate('nope');

      const error = browser.getState().error;
      expect(error).toEqual({ code: 'not-found' });
      expect(Object.keys(error ?? {})).toEqual(['code']);
      expect(JSON.stringify(browser.getState())).not.toContain('zzq message');
    });

    it.each<[string, () => Response | Promise<Response>, string]>([
      ['接続の失敗', () => Promise.reject(new TypeError('fetch failed')), 'network'],
      ['約束の形でない応答', () => text(200, 'zzq'), 'invalid-response'],
    ])('F-004/AC-10 %s でも、error のオブジェクトのキーは code だけ', async (_label, respond, code) => {
      const fake = fakeFetch(respond);
      const browser = makeBrowser(fake);

      await browser.navigate('nope');

      const error = browser.getState().error;
      expect(error).toEqual({ code });
      expect(Object.keys(error ?? {})).toEqual(['code']);
    });

    it('F-004/AC-10 状態のオブジェクトのキーは path・entries・loading・error・selectedPath だけ(作った直後・取得の間・成功の後・選択の後・失敗の後)', async () => {
      const gate = deferred<Response>();
      const fake = fakeFetch((requested, index) => {
        if (index === 0) return gate.promise;
        return requested === 'nope' ? failure(404, 'not-found') : listing(requested);
      });
      const browser = makeBrowser(fake);
      const seen: FileBrowserState[] = [browser.getState()];
      browser.subscribe((state) => {
        seen.push(state);
      });

      const pending = browser.navigate('docs');
      await settle();
      seen.push(browser.getState());
      gate.resolve(listing('docs'));
      await pending;
      browser.select('docs/a.txt');
      await browser.navigate('nope');
      seen.push(browser.getState());

      expect(seen.length).toBeGreaterThanOrEqual(5);
      for (const state of seen) {
        expect(Object.keys(state).sort()).toEqual(STATE_KEYS);
      }
    });
  });

  describe('[15] 文言を持たない(ソース)', () => {
    it('F-004/AC-10 packages/core/src の .ts(api-types.ts を除く)は、コメントを除くと日本語の文字を含まない', () => {
      const sources = coreSources();
      expect(sources.map((source) => source.file)).toContain('index.ts');

      for (const source of sources) {
        expect(offendingLines(source.code, /[\u3040-\u30ff\u4e00-\u9fff]/), source.file).toEqual([]);
      }
    });
  });

  describe('[16] baseUrl の扱い', () => {
    it.each([
      ['/filetto', '/filetto/api/files?path=docs'],
      ['/filetto/', '/filetto/api/files?path=docs'],
      ['', '/api/files?path=docs'],
      ['http://localhost:8787', 'http://localhost:8787/api/files?path=docs'],
      ['http://localhost:8787/base/', 'http://localhost:8787/base/api/files?path=docs'],
    ])("F-004/AC-19 baseUrl が '%s' のとき、fetch の URL は %s", async (baseUrl, expected) => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake, baseUrl);

      await browser.navigate('docs');

      expect(fake.calls).toHaveLength(1);
      expect(at(fake.calls, 0).input).toBe(expected);
      expect(browser.getState().error).toBeNull();
    });
  });

  describe('[17] 実行環境に依らない(ソース)', () => {
    it('F-004/AC-1 packages/core/src の .ts(api-types.ts を除く)は、コメントを除くと document・window・localStorage・navigator という識別子を含まない', () => {
      const sources = coreSources();
      expect(sources.map((source) => source.file)).toContain('index.ts');

      for (const source of sources) {
        expect(offendingLines(source.code, /\b(document|window|localStorage|navigator)\b/), source.file).toEqual([]);
      }
    });

    it('F-004/AC-1 行頭が import で始まる行の import 元は、相対パス(./ か ../ で始まる)だけ', () => {
      const sources = coreSources();
      expect(sources.map((source) => source.file)).toContain('index.ts');

      for (const source of sources) {
        const lines = source.code.split('\n');
        lines.forEach((line, index) => {
          if (!line.startsWith('import ')) return;
          // The specifier may sit on a later line when the import spans several lines.
          const match = /['"]([^'"]*)['"]/.exec(lines.slice(index).join('\n'));
          const specifier = match?.[1];
          expect(specifier, `${source.file}:${index + 1}`).toBeDefined();
          expect(specifier ?? '', `${source.file}:${index + 1}`).toMatch(/^\.\.?\//);
        });
      }
    });
  });

  describe('[18] 実体を 2 つ以上置ける', () => {
    it('F-004/AC-1 同じ client から作った 2 つのファイルブラウザは、状態と購読が独立している', async () => {
      const fake = fakeFetch();
      const client = createFilettoClient({ baseUrl: '', fetch: fake.fetch });
      const one = client.createFileBrowser();
      const other = client.createFileBrowser();
      const otherBefore = other.getState();
      let oneNotified = 0;
      let otherNotified = 0;
      one.subscribe(() => {
        oneNotified += 1;
      });
      other.subscribe(() => {
        otherNotified += 1;
      });

      await one.navigate('docs');
      one.select('docs/a.txt');
      await settle();

      expect(one.getState().path).toBe('docs');
      expect(one.getState().selectedPath).toBe('docs/a.txt');
      expect(oneNotified).toBeGreaterThan(0);
      expect(otherNotified).toBe(0);
      expect(Object.is(other.getState(), otherBefore)).toBe(true);
      expect(other.getState().path).toBe('');
      expect(other.getState().entries).toEqual([]);
      expect(other.getState().selectedPath).toBeNull();

      const oneNotifiedBefore = oneNotified;
      const oneBefore = one.getState();
      await other.navigate('other');
      await settle();

      expect(other.getState().path).toBe('other');
      expect(otherNotified).toBeGreaterThan(0);
      expect(oneNotified).toBe(oneNotifiedBefore);
      expect(Object.is(one.getState(), oneBefore)).toBe(true);
    });
  });

  describe('実物のサーバーのアプリへつなぐ', () => {
    let tempRoot: string;
    let sourceDir: string;

    beforeEach(() => {
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-core-'));
      sourceDir = path.join(tempRoot, 'source');
      fs.mkdirSync(path.join(sourceDir, 'docs', 'sub'), { recursive: true });
      fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), 'content of docs/a.txt\n');
    });

    afterEach(() => {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    async function connect(baseUrl: string, basePath?: string): Promise<{ browser: FileBrowser; fetch: FetchLike }> {
      const source = await openSourceRoot(sourceDir);
      const app = createApp({ source, ...(basePath === undefined ? {} : { basePath }) });
      const fetch: FetchLike = async (input, init) =>
        await app.request(input, { ...init, headers: { ...(init?.headers ?? {}), host: 'localhost' } });
      return { browser: createFilettoClient({ baseUrl, fetch }).createFileBrowser(), fetch };
    }

    describe('[19] ベースパスなし', () => {
      it("F-004/AC-2 navigate('docs') の後の entries が、サーバーの一覧(a.txt と sub)と一致する", async () => {
        const { browser, fetch } = await connect('http://localhost');

        await browser.navigate('docs');

        const state = browser.getState();
        expect(state.error).toBeNull();
        expect(state.loading).toBe(false);
        expect(state.path).toBe('docs');
        expect(state.entries.map((entry) => entry.name).sort()).toEqual(['a.txt', 'sub']);
        const direct = await fetch('http://localhost/api/files?path=docs');
        expect(direct.status).toBe(200);
        const body = (await direct.json()) as { entries: unknown };
        expect(state.entries).toEqual(body.entries);
      });

      it("F-004/AC-3 存在しないパスは error の code が 'not-found'", async () => {
        const { browser } = await connect('http://localhost');

        await expect(browser.navigate('nope')).resolves.toBeUndefined();

        expect(browser.getState().error?.code).toBe('not-found');
      });

      it("F-004/AC-3 原本の外('../x')は error の code が 'outside-root'", async () => {
        const { browser } = await connect('http://localhost');

        await expect(browser.navigate('../x')).resolves.toBeUndefined();

        expect(browser.getState().error?.code).toBe('outside-root');
      });
    });

    describe('[20] ベースパスつき', () => {
      it("F-004/AC-19 basePath が '/filetto' のアプリへ baseUrl 'http://localhost/filetto' でつなぐと、navigate('') が原本の直下の一覧を返す", async () => {
        const { browser } = await connect('http://localhost/filetto', '/filetto');

        await browser.navigate('');

        const state = browser.getState();
        expect(state.error).toBeNull();
        expect(state.path).toBe('');
        expect(state.entries.map((entry) => entry.name)).toEqual(['docs']);
        expect(at(state.entries, 0).kind).toBe('directory');
      });
    });
  });

  describe('[21] fetch を省いたとき', () => {
    it('F-004/AC-2 fetch を省くと globalThis.fetch を使う', async () => {
      const fake = fakeFetch();
      vi.stubGlobal('fetch', fake.fetch);
      const browser = createFilettoClient({ baseUrl: 'http://localhost:8787' }).createFileBrowser();

      await browser.navigate('docs');

      expect(fake.calls).toHaveLength(1);
      expect(at(fake.calls, 0).input).toBe('http://localhost:8787/api/files?path=docs');
      expect(browser.getState().path).toBe('docs');
      expect(browser.getState().error).toBeNull();
    });

    it('F-004/AC-2 呼ぶ時点の globalThis.fetch を使う(client を作った後に差し替えても、差し替えたものが呼ばれる)', async () => {
      const early = fakeFetch();
      vi.stubGlobal('fetch', early.fetch);
      const browser = createFilettoClient({ baseUrl: 'http://localhost:8787' }).createFileBrowser();
      const late = fakeFetch();
      vi.stubGlobal('fetch', late.fetch);

      await browser.navigate('docs');

      expect(early.calls).toHaveLength(0);
      expect(late.calls).toHaveLength(1);
      expect(browser.getState().path).toBe('docs');
    });
  });
});
