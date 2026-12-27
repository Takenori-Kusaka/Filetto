import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type { FileBrowser, FileEntry, FilettoClientOptions } from '../../packages/core/src/index.js';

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
const HTML_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;
const ROW_NAMES = ['sub', 'a.txt', 'b.txt', 'c.txt'];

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

/** The value of the query `path` of a recorded call (a missing query reads as the root). */
function requestedPath(input: string): string {
  return new URL(input, 'http://base.test').searchParams.get('path') ?? '';
}

function requestedPaths(fake: FakeFetch): string[] {
  return fake.calls.map((call) => requestedPath(call.input));
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function file(directory: string, name: string): FileEntry {
  const prefix = directory === '' ? '' : `${directory}/`;
  return { name, path: `${prefix}${name}`, kind: 'file', size: 12, modifiedAt: '2026-01-01T00:00:00.000Z' };
}

function directoryEntry(directory: string, name: string): FileEntry {
  const prefix = directory === '' ? '' : `${directory}/`;
  return { name, path: `${prefix}${name}`, kind: 'directory', size: 0, modifiedAt: '2026-01-02T00:00:00.000Z' };
}

/** One directory `sub`, then the files `a.txt`, `b.txt`, `c.txt` (in this order). */
function fourEntries(directory: string): FileEntry[] {
  return [
    directoryEntry(directory, 'sub'),
    file(directory, 'a.txt'),
    file(directory, 'b.txt'),
    file(directory, 'c.txt'),
  ];
}

function listing(directory: string, entries: readonly FileEntry[]): Response {
  return json(200, { path: directory, entries });
}

/** `docs` has the four entries; every other path is an empty directory. */
function defaultResponder(requested: string): Response {
  return listing(requested, requested === 'docs' ? fourEntries('docs') : []);
}

/** A fetch that records every call. */
function fakeFetch(responder: Responder = defaultResponder): FakeFetch {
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

function makeBrowser(fake: FakeFetch): FileBrowser {
  return createFilettoClient({ baseUrl: '', fetch: fake.fetch }).createFileBrowser();
}

/** A browser that has loaded `docs` (four entries, nothing selected, one fetch call so far). */
async function loadedDocs(responder?: Responder): Promise<{ browser: FileBrowser; fake: FakeFetch }> {
  const fake = fakeFetch(responder);
  const browser = makeBrowser(fake);
  await browser.navigate('docs');
  expect(browser.getState().entries.map((entry) => entry.name)).toEqual(ROW_NAMES);
  expect(browser.getState().selectedPath).toBeNull();
  expect(fake.calls).toHaveLength(1);
  return { browser, fake };
}

/**
 * A browser that shows the four entries of `docs` while a second request (refresh) is pending.
 * `finish()` answers the pending request and waits for it.
 */
async function loadingDocs(): Promise<{ browser: FileBrowser; fake: FakeFetch; finish(): Promise<void> }> {
  const gate = deferred<Response>();
  const { browser, fake } = await loadedDocs((requested, index) =>
    index === 0 ? defaultResponder(requested) : gate.promise,
  );
  const pending = browser.refresh();
  await settle();
  expect(browser.getState().loading).toBe(true);
  return {
    browser,
    fake,
    async finish(): Promise<void> {
      gate.resolve(listing('docs', fourEntries('docs')));
      await pending;
    },
  };
}

function entryNamed(browser: FileBrowser, name: string): FileEntry {
  const found = browser.getState().entries.find((entry) => entry.name === name);
  if (found === undefined) {
    throw new Error(`no entry named ${name}`);
  }
  return found;
}

/** Sends one key to the list; returns the spy given as `preventDefault`. */
function press(browser: FileBrowser, key: string): ReturnType<typeof vi.fn> {
  const preventDefault = vi.fn();
  browser.getListProps().onKeyDown({ key, preventDefault });
  return preventDefault;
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

describe('見た目を持たないコアのファイルブラウザの属性の組(F-004 Task-3)', () => {
  describe('[1] 一覧の属性の組', () => {
    it("F-004/AC-4 getListProps() は role: 'listbox'・tabIndex: 0・aria-busy: false・onKeyDown(関数)を持ち、選択が無いとき aria-activedescendant は undefined", async () => {
      const { browser } = await loadedDocs();

      const props = browser.getListProps();

      expect(props).toMatchObject({ role: 'listbox', tabIndex: 0, 'aria-busy': false });
      expect(typeof props.onKeyDown).toBe('function');
      expect(props['aria-activedescendant']).toBeUndefined();
    });

    it('F-004/AC-4 読み込み中の getListProps() は aria-busy: true で、読み込みが終わると false', async () => {
      const { browser, finish } = await loadingDocs();

      expect(browser.getListProps()).toMatchObject({ role: 'listbox', tabIndex: 0, 'aria-busy': true });

      await finish();

      expect(browser.getListProps()['aria-busy']).toBe(false);
    });
  });

  describe('[2] 行の属性の組', () => {
    it.each([
      ['sub', 'directory'],
      ['a.txt', 'file'],
    ])("F-004/AC-4 getRowProps(%s) は role: 'option'・data-kind: '%s'・aria-selected: false・onClick・onDoubleClick(関数)・空でない id を持つ", async (name, kind) => {
      const { browser } = await loadedDocs();

      const props = browser.getRowProps(entryNamed(browser, name));

      expect(props).toMatchObject({ role: 'option', 'data-kind': kind, 'aria-selected': false });
      expect(typeof props.onClick).toBe('function');
      expect(typeof props.onDoubleClick).toBe('function');
      expect(typeof props.id).toBe('string');
      expect(props.id).not.toBe('');
    });

    it('F-004/AC-4 選ばれているエントリの行だけ aria-selected が true', async () => {
      const { browser } = await loadedDocs();

      browser.select('docs/b.txt');

      const selected = browser.getState().entries.map((entry) => browser.getRowProps(entry)['aria-selected']);
      expect(selected).toEqual([false, false, true, false]);
    });
  });

  describe('[3] 行の id', () => {
    it('F-004/AC-4 行の id は行ごとに異なり、同じエントリについて何度呼んでも同じ値で、HTML の id として使える形', async () => {
      const { browser } = await loadedDocs();
      const entries = browser.getState().entries;

      const ids = entries.map((entry) => browser.getRowProps(entry).id);
      const again = entries.map((entry) => browser.getRowProps(entry).id);

      expect(new Set(ids).size).toBe(entries.length);
      expect(again).toEqual(ids);
      for (const id of ids) {
        expect(id).toMatch(HTML_ID);
      }
    });

    it('F-004/AC-4 エントリの名前が日本語・空白・記号を含んでいても、id は行ごとに異なり、呼び直しても同じ値で、HTML の id として使える形', async () => {
      const names = ['日本語.txt', '日本誤.txt', 'a b.txt', 'a_b.txt', 'a-b.txt', '#1 (copy)&x=y.txt', '資料 フォルダ'];
      const special = names.map((name) =>
        name === '資料 フォルダ' ? directoryEntry('docs', name) : file('docs', name),
      );
      const fake = fakeFetch((requested) => listing(requested, special));
      const browser = makeBrowser(fake);
      await browser.navigate('docs');
      const entries = browser.getState().entries;
      expect(entries.map((entry) => entry.name)).toEqual(names);

      const ids = entries.map((entry) => browser.getRowProps(entry).id);
      const again = entries.map((entry) => browser.getRowProps(entry).id);

      expect(new Set(ids).size).toBe(names.length);
      expect(again).toEqual(ids);
      for (const id of ids) {
        expect(id).toMatch(HTML_ID);
      }
    });
  });

  describe('[4] 2 つのストアの行の id', () => {
    it('F-004/AC-4 同じ client から作った 2 つのストアで、同じパスのエントリの行の id は互いに異なる', async () => {
      const fake = fakeFetch();
      const client = createFilettoClient({ baseUrl: '', fetch: fake.fetch });
      const one = client.createFileBrowser();
      const other = client.createFileBrowser();
      await one.navigate('docs');
      await other.navigate('docs');

      const oneIds = one.getState().entries.map((entry) => one.getRowProps(entry).id);
      const otherIds = other.getState().entries.map((entry) => other.getRowProps(entry).id);

      expect(oneIds).toHaveLength(4);
      expect(otherIds).toHaveLength(4);
      expect(new Set([...oneIds, ...otherIds]).size).toBe(8);
    });
  });

  describe('[5] 行のクリック', () => {
    it('F-004/AC-4 行の onClick() はその行を選び、aria-activedescendant はその行の id、その行だけ aria-selected が true になる', async () => {
      const { browser, fake } = await loadedDocs();
      const target = entryNamed(browser, 'a.txt');

      browser.getRowProps(target).onClick();

      expect(browser.getState().selectedPath).toBe('docs/a.txt');
      const row = browser.getRowProps(target);
      expect(browser.getListProps()['aria-activedescendant']).toBe(row.id);
      expect(row['aria-selected']).toBe(true);
      for (const name of ['sub', 'b.txt', 'c.txt']) {
        expect(browser.getRowProps(entryNamed(browser, name))['aria-selected'], name).toBe(false);
      }
      expect(fake.calls).toHaveLength(1);
    });

    it('F-004/AC-4 別の行の onClick() を呼ぶと、選択はその行へ移る', async () => {
      const { browser } = await loadedDocs();
      browser.getRowProps(entryNamed(browser, 'a.txt')).onClick();

      browser.getRowProps(entryNamed(browser, 'sub')).onClick();

      expect(browser.getState().selectedPath).toBe('docs/sub');
      expect(browser.getListProps()['aria-activedescendant']).toBe(browser.getRowProps(entryNamed(browser, 'sub')).id);
      expect(browser.getRowProps(entryNamed(browser, 'a.txt'))['aria-selected']).toBe(false);
    });
  });

  describe('[6] 行のダブルクリック', () => {
    it('F-004/AC-4 ディレクトリの行の onDoubleClick() は、そのディレクトリのパスで fetch を呼ぶ', async () => {
      const { browser, fake } = await loadedDocs();

      browser.getRowProps(entryNamed(browser, 'sub')).onDoubleClick();
      await settle();

      expect(requestedPaths(fake)).toEqual(['docs', 'docs/sub']);
      expect(browser.getState().path).toBe('docs/sub');
    });

    it('F-004/AC-4 ファイルの行の onDoubleClick() は fetch を呼ばない', async () => {
      const { browser, fake } = await loadedDocs();

      browser.getRowProps(entryNamed(browser, 'a.txt')).onDoubleClick();
      await settle();

      expect(fake.calls).toHaveLength(1);
      expect(browser.getState().path).toBe('docs');
    });
  });

  describe('[7] 属性の組は、いまの状態を映す', () => {
    it('F-004/AC-4 選択が変わった後に呼び直した属性の組は新しい値を返し、前に受け取ったオブジェクトは書き換わらない', async () => {
      const { browser } = await loadedDocs();
      const target = entryNamed(browser, 'b.txt');
      const listBefore = browser.getListProps();
      const rowBefore = browser.getRowProps(target);
      const rowId = rowBefore.id;

      browser.select('docs/b.txt');

      expect(browser.getListProps()['aria-activedescendant']).toBe(rowId);
      expect(browser.getRowProps(target)['aria-selected']).toBe(true);
      expect(listBefore['aria-activedescendant']).toBeUndefined();
      expect(rowBefore['aria-selected']).toBe(false);
      expect(rowBefore.id).toBe(rowId);

      const listSelected = browser.getListProps();
      const rowSelected = browser.getRowProps(target);
      browser.select(null);

      expect(browser.getListProps()['aria-activedescendant']).toBeUndefined();
      expect(browser.getRowProps(target)['aria-selected']).toBe(false);
      expect(listSelected['aria-activedescendant']).toBe(rowId);
      expect(rowSelected['aria-selected']).toBe(true);
    });

    it('F-004/AC-4 読み込みが始まった後・終わった後に呼び直した getListProps() は新しい aria-busy を返し、前のオブジェクトは書き換わらない', async () => {
      const gate = deferred<Response>();
      const { browser } = await loadedDocs((requested, index) =>
        index === 0 ? defaultResponder(requested) : gate.promise,
      );
      const idle = browser.getListProps();

      const pending = browser.refresh();
      await settle();
      const busy = browser.getListProps();

      expect(busy['aria-busy']).toBe(true);
      expect(idle['aria-busy']).toBe(false);

      gate.resolve(listing('docs', fourEntries('docs')));
      await pending;

      expect(browser.getListProps()['aria-busy']).toBe(false);
      expect(busy['aria-busy']).toBe(true);
    });
  });

  describe('[8] 選択が無いときの ↑・↓', () => {
    it('F-004/AC-5 選択が無いとき、ArrowDown で最初の行が選ばれる', async () => {
      const { browser } = await loadedDocs();

      press(browser, 'ArrowDown');

      expect(browser.getState().selectedPath).toBe('docs/sub');
    });

    it('F-004/AC-5 選択が無いとき、ArrowUp で最後の行が選ばれる', async () => {
      const { browser } = await loadedDocs();

      press(browser, 'ArrowUp');

      expect(browser.getState().selectedPath).toBe('docs/c.txt');
    });
  });

  describe('[9] ↑・↓ で選択が移動する', () => {
    it('F-004/AC-5 ArrowDown は次の行を選び、最後の行では選択を変えない', async () => {
      const { browser } = await loadedDocs();
      browser.select('docs/sub');
      const seen: Array<string | null> = [];

      for (let count = 0; count < 5; count += 1) {
        press(browser, 'ArrowDown');
        seen.push(browser.getState().selectedPath);
      }

      expect(seen).toEqual(['docs/a.txt', 'docs/b.txt', 'docs/c.txt', 'docs/c.txt', 'docs/c.txt']);
    });

    it('F-004/AC-5 ArrowUp は前の行を選び、最初の行では選択を変えない', async () => {
      const { browser } = await loadedDocs();
      browser.select('docs/c.txt');
      const seen: Array<string | null> = [];

      for (let count = 0; count < 5; count += 1) {
        press(browser, 'ArrowUp');
        seen.push(browser.getState().selectedPath);
      }

      expect(seen).toEqual(['docs/b.txt', 'docs/a.txt', 'docs/sub', 'docs/sub', 'docs/sub']);
    });

    it('F-004/AC-5 キーで選んだ行は、aria-activedescendant と aria-selected に映る', async () => {
      const { browser } = await loadedDocs();

      press(browser, 'ArrowDown');
      press(browser, 'ArrowDown');

      const row = browser.getRowProps(entryNamed(browser, 'a.txt'));
      expect(browser.getState().selectedPath).toBe('docs/a.txt');
      expect(row['aria-selected']).toBe(true);
      expect(browser.getListProps()['aria-activedescendant']).toBe(row.id);
    });
  });

  describe('[10] Home・End', () => {
    it.each<[string, string | null]>([
      ['選択が無い', null],
      ['途中の行が選ばれている', 'docs/b.txt'],
      ['最後の行が選ばれている', 'docs/c.txt'],
    ])('F-004/AC-5 Home は最初の行を選ぶ(%s とき)', async (_label, selected) => {
      const { browser } = await loadedDocs();
      browser.select(selected);

      press(browser, 'Home');

      expect(browser.getState().selectedPath).toBe('docs/sub');
    });

    it.each<[string, string | null]>([
      ['選択が無い', null],
      ['途中の行が選ばれている', 'docs/a.txt'],
      ['最初の行が選ばれている', 'docs/sub'],
    ])('F-004/AC-5 End は最後の行を選ぶ(%s とき)', async (_label, selected) => {
      const { browser } = await loadedDocs();
      browser.select(selected);

      press(browser, 'End');

      expect(browser.getState().selectedPath).toBe('docs/c.txt');
    });
  });

  describe('[11] Enter', () => {
    it('F-004/AC-5 ディレクトリの行が選ばれているとき、Enter でそのディレクトリのパスで fetch を呼ぶ', async () => {
      const { browser, fake } = await loadedDocs();
      browser.select('docs/sub');

      press(browser, 'Enter');
      await settle();

      expect(requestedPaths(fake)).toEqual(['docs', 'docs/sub']);
      expect(browser.getState().path).toBe('docs/sub');
    });

    it('F-004/AC-5 ファイルの行が選ばれているときの Enter は fetch を呼ばない', async () => {
      const { browser, fake } = await loadedDocs();
      browser.select('docs/a.txt');

      press(browser, 'Enter');
      await settle();

      expect(fake.calls).toHaveLength(1);
      expect(browser.getState().path).toBe('docs');
    });

    it('F-004/AC-5 選択が無いときの Enter は fetch を呼ばない', async () => {
      const { browser, fake } = await loadedDocs();

      press(browser, 'Enter');
      await settle();

      expect(fake.calls).toHaveLength(1);
      expect(browser.getState().path).toBe('docs');
    });
  });

  describe('[12] preventDefault', () => {
    it.each<[string, string | null]>([
      ['ArrowDown', null],
      ['ArrowDown', 'docs/a.txt'],
      ['ArrowUp', null],
      ['ArrowUp', 'docs/b.txt'],
      ['Home', 'docs/c.txt'],
      ['End', 'docs/sub'],
      ['Enter', 'docs/sub'],
    ])('F-004/AC-5 %s を処理したとき(選択: %s)、preventDefault を 1 回呼ぶ', async (key, selected) => {
      const { browser } = await loadedDocs();
      browser.select(selected);

      const preventDefault = press(browser, key);
      await settle();

      expect(preventDefault).toHaveBeenCalledTimes(1);
    });

    it.each(['a', 'Tab', 'Escape'])("F-004/AC-5 処理しないキー('%s')では preventDefault を呼ばず、状態も変えない", async (key) => {
      const { browser, fake } = await loadedDocs();
      browser.select('docs/sub');
      const before = browser.getState();
      const copy = structuredClone(before);
      let notified = 0;
      browser.subscribe(() => {
        notified += 1;
      });

      const preventDefault = press(browser, key);
      await settle();

      expect(preventDefault).not.toHaveBeenCalled();
      expect(browser.getState()).toEqual(copy);
      expect(notified).toBe(0);
      expect(fake.calls).toHaveLength(1);
    });

    it('F-004/AC-5 preventDefault の無い出来事を渡しても例外にならない', async () => {
      const { browser } = await loadedDocs();

      expect(() => {
        browser.getListProps().onKeyDown({ key: 'ArrowDown' });
      }).not.toThrow();
      expect(browser.getState().selectedPath).toBe('docs/sub');

      for (const key of ['ArrowUp', 'Home', 'End', 'Enter', 'a', 'Tab', 'Escape']) {
        expect(() => {
          browser.getListProps().onKeyDown({ key });
        }, key).not.toThrow();
      }
      await settle();
    });
  });

  describe('[13] エントリが 0 件', () => {
    it.each(['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', 'a', 'Tab', 'Escape'])(
      "F-004/AC-5 エントリが 0 件のとき、'%s' は例外にならず、選択は null のまま",
      async (key) => {
        const fake = fakeFetch();
        const browser = makeBrowser(fake);
        await browser.navigate('empty');
        expect(browser.getState().entries).toEqual([]);

        expect(() => {
          press(browser, key);
        }).not.toThrow();
        expect(() => {
          browser.getListProps().onKeyDown({ key });
        }).not.toThrow();
        await settle();

        expect(browser.getState().selectedPath).toBeNull();
      },
    );

    it('F-004/AC-5 作った直後(一覧をまだ取得していない)でも、どのキーも例外にならず、選択は null のまま', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);

      for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', 'a']) {
        expect(() => {
          press(browser, key);
        }, key).not.toThrow();
      }
      await settle();

      expect(browser.getState().selectedPath).toBeNull();
    });
  });

  describe('[14] 読み込み中のキー', () => {
    it('F-004/AC-5 読み込み中でも、直前の一覧に対して、キーで選択を動かせる', async () => {
      const { browser, finish } = await loadingDocs();
      expect(browser.getState().entries.map((entry) => entry.name)).toEqual(ROW_NAMES);
      const seen: Array<string | null> = [];

      for (const key of ['ArrowDown', 'ArrowDown', 'End', 'ArrowUp', 'Home']) {
        press(browser, key);
        expect(browser.getState().loading, key).toBe(true);
        seen.push(browser.getState().selectedPath);
      }

      expect(seen).toEqual(['docs/sub', 'docs/a.txt', 'docs/c.txt', 'docs/b.txt', 'docs/sub']);
      await finish();
    });
  });

  describe('[15] パンくずの一覧', () => {
    it("F-004/AC-4 現在のパスが 'a/b/c' のとき、getBreadcrumbs() はルートから現在のディレクトリまでを返す", async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('a/b/c');
      expect(browser.getState().path).toBe('a/b/c');

      expect(browser.getBreadcrumbs()).toEqual([
        { name: '', path: '' },
        { name: 'a', path: 'a' },
        { name: 'b', path: 'a/b' },
        { name: 'c', path: 'a/b/c' },
      ]);
    });

    it("F-004/AC-4 ルートに居るとき、getBreadcrumbs() は [{ name: '', path: '' }] を返す(作った直後・ルートを取得した後)", async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);

      expect(browser.getBreadcrumbs()).toEqual([{ name: '', path: '' }]);

      await browser.navigate('');

      expect(browser.getState().path).toBe('');
      expect(browser.getBreadcrumbs()).toEqual([{ name: '', path: '' }]);
    });

    it('F-004/AC-4 移動すると、getBreadcrumbs() は新しい現在のディレクトリまでを返す', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('a/b/c');

      await browser.up();

      expect(browser.getBreadcrumbs()).toEqual([
        { name: '', path: '' },
        { name: 'a', path: 'a' },
        { name: 'b', path: 'a/b' },
      ]);
    });
  });

  describe('[16] パンくずの属性の組', () => {
    it("F-004/AC-4 getBreadcrumbProps(index) は onClick(関数)を持ち、aria-current は最後のパンくずだけ 'page'", async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('a/b/c');
      expect(browser.getBreadcrumbs()).toHaveLength(4);

      const all = [0, 1, 2, 3].map((index) => browser.getBreadcrumbProps(index));

      for (const props of all) {
        expect(typeof props.onClick).toBe('function');
      }
      expect(all.map((props) => props['aria-current'])).toEqual([undefined, undefined, undefined, 'page']);
    });

    it("F-004/AC-4 ルートに居るとき、ルートのパンくずの aria-current は 'page'", async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('');

      const props = browser.getBreadcrumbProps(0);

      expect(typeof props.onClick).toBe('function');
      expect(props['aria-current']).toBe('page');
    });
  });

  describe('[17] パンくずのクリック', () => {
    it("F-004/AC-4 getBreadcrumbProps(1).onClick() は、そのパンくずのパス('a')で fetch を呼ぶ", async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('a/b/c');

      browser.getBreadcrumbProps(1).onClick();
      await settle();

      expect(requestedPaths(fake)).toEqual(['a/b/c', 'a']);
      expect(browser.getState().path).toBe('a');
    });

    it('F-004/AC-4 getBreadcrumbProps(0).onClick() は、ルートへ移動する', async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('a/b/c');

      browser.getBreadcrumbProps(0).onClick();
      await settle();

      expect(requestedPaths(fake)).toEqual(['a/b/c', '']);
      expect(browser.getState().path).toBe('');
    });

    it.each([-1, 4, 99])('F-004/AC-4 範囲の外の index(%i)の onClick() は、例外にならず、fetch を呼ばない', async (index) => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('a/b/c');
      expect(browser.getBreadcrumbs()).toHaveLength(4);

      expect(() => {
        browser.getBreadcrumbProps(index).onClick();
      }).not.toThrow();
      await settle();

      expect(fake.calls).toHaveLength(1);
      expect(browser.getState().path).toBe('a/b/c');
    });
  });

  describe('[18] 操作のボタンの属性の組', () => {
    it.each(['up', 'refresh'] as const)(
      "F-004/AC-4 getActionProps('%s') は type: 'button'・disabled・disabled と同じ値の aria-disabled・onClick(関数)を持つ",
      async (action) => {
        const { browser, finish } = await loadingDocs();

        const whileLoading = browser.getActionProps(action);
        await finish();
        const afterLoading = browser.getActionProps(action);
        const atRoot = makeBrowser(fakeFetch()).getActionProps(action);

        for (const props of [whileLoading, afterLoading, atRoot]) {
          expect(props.type).toBe('button');
          expect(typeof props.disabled).toBe('boolean');
          expect(props['aria-disabled']).toBe(props.disabled);
          expect(typeof props.onClick).toBe('function');
        }
      },
    );
  });

  describe("[19] 'up' のボタン", () => {
    it("F-004/AC-4 'up' は、ルートに居るとき disabled: true(作った直後・ルートを取得した後)", async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);

      expect(browser.getActionProps('up')).toMatchObject({ disabled: true, 'aria-disabled': true });

      await browser.navigate('');

      expect(browser.getActionProps('up')).toMatchObject({ disabled: true, 'aria-disabled': true });
    });

    it("F-004/AC-4 'up' は、ルート以外に居るとき disabled: false", async () => {
      const { browser } = await loadedDocs();

      expect(browser.getActionProps('up')).toMatchObject({ disabled: false, 'aria-disabled': false });
    });

    it.each([
      ['docs', ''],
      ['a/b/c', 'a/b'],
    ])("F-004/AC-4 'up' の onClick() は、'%s' に居るとき 1 つ上('%s')を取得する", async (from, parent) => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate(from);

      browser.getActionProps('up').onClick();
      await settle();

      expect(requestedPaths(fake)).toEqual([from, parent]);
      expect(browser.getState().path).toBe(parent);
    });

    it("F-004/AC-4 ルートに居るときの 'up' の onClick() は、例外にならず、fetch を呼ばない", async () => {
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('');
      const before = browser.getState();

      expect(() => {
        browser.getActionProps('up').onClick();
      }).not.toThrow();
      await settle();

      expect(fake.calls).toHaveLength(1);
      expect(browser.getState()).toEqual(before);
    });
  });

  describe("[20] 'refresh' のボタンと、読み込み中の無効", () => {
    it("F-004/AC-4 'refresh' の onClick() は、現在のパスを取得し直す", async () => {
      const { browser, fake } = await loadedDocs();

      browser.getActionProps('refresh').onClick();
      await settle();

      expect(requestedPaths(fake)).toEqual(['docs', 'docs']);
      expect(browser.getState().path).toBe('docs');
    });

    it("F-004/AC-4 読み込み中は 'up' も 'refresh' も disabled: true", async () => {
      const { browser, finish } = await loadingDocs();
      expect(browser.getState().path).toBe('docs');

      expect(browser.getActionProps('up')).toMatchObject({ disabled: true, 'aria-disabled': true });
      expect(browser.getActionProps('refresh')).toMatchObject({ disabled: true, 'aria-disabled': true });

      await finish();

      // 'up' is not at the root here, so it is enabled again once loading has ended.
      expect(browser.getActionProps('up')).toMatchObject({ disabled: false, 'aria-disabled': false });
    });
  });

  describe('[21] DOM に触れない', () => {
    it('F-004/AC-1 属性の組を作る関数と onKeyDown は、document・window の無い環境で動く', async () => {
      expect('document' in globalThis).toBe(false);
      expect('window' in globalThis).toBe(false);
      const fake = fakeFetch();
      const browser = makeBrowser(fake);
      await browser.navigate('docs');

      expect(() => {
        browser.getListProps();
        for (const entry of browser.getState().entries) {
          browser.getRowProps(entry);
        }
        browser.getBreadcrumbs().forEach((_crumb, index) => {
          browser.getBreadcrumbProps(index);
        });
        browser.getActionProps('up');
        browser.getActionProps('refresh');
        for (const key of ['ArrowDown', 'ArrowUp', 'End', 'Home', 'a', 'Enter']) {
          press(browser, key);
        }
      }).not.toThrow();
      await settle();

      // Home selected the directory `sub`, then Enter moved into it.
      expect(requestedPaths(fake)).toEqual(['docs', 'docs/sub']);
    });

    it('F-004/AC-1 packages/core/src の .ts(api-types.ts を除く)は、コメントを除くと document・window・KeyboardEvent・HTMLElement という識別子を含まない', () => {
      const sources = coreSources();
      expect(sources.map((source) => source.file)).toContain('index.ts');
      expect(sources.map((source) => source.file)).toContain('file-browser.ts');

      for (const source of sources) {
        expect(offendingLines(source.code, /\b(document|window|KeyboardEvent|HTMLElement)\b/), source.file).toEqual([]);
      }
    });
  });
});
