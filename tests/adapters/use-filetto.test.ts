// Vue と Svelte のアダプタが、コアのストアを包んで返す関数 useFiletto(F-004 基準 31・32)。
// 包んだストアを要素へ展開したときにハンドラが呼ばれること(基準 31 (ii))と、Svelte のテンプレートが
// 再描画されること(基準 32)は、ブラウザの試験(tests/e2e/adapters.test.ts)で確かめる。
import { describe, expect, it } from 'vitest';
import { effectScope, watchEffect } from 'vue';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type { FileBrowser, FileEntry, FilettoClientOptions, Trash, TrashItem } from '../../packages/core/src/index.js';
import { toSvelteProps, useFiletto as useSvelteFiletto } from '../../packages/svelte/src/index.js';
import { toVueProps, useFiletto as useVueFiletto } from '../../packages/vue/src/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;
type Props = Record<string, unknown>;
type Members = Record<string, unknown>;

/** The shape `useFiletto` accepts */
interface StoreLike {
  getState(): unknown;
  subscribe(listener: never): () => void;
}

type Wrapped<Store extends StoreLike> = Store & { readonly state: ReturnType<Store['getState']> };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A fetch that answers every listing with one file and one directory, and the trash with one item. */
const fakeFetch: FetchLike = (input) => {
  const url = new URL(input, 'http://base.test');
  if (url.pathname === '/api/trash') {
    return Promise.resolve(
      json(200, {
        retention: 'days',
        retentionDays: 30,
        items: [{ id: 'item-1', originalPath: 'docs/a.txt', deletedAt: '2026-01-01T00:00:00.000Z', size: 1, remainingDays: 30 }],
      }),
    );
  }
  const directory = url.searchParams.get('path') ?? '';
  const prefix = directory === '' ? '' : `${directory}/`;
  return Promise.resolve(
    json(200, {
      path: directory,
      entries: [
        { name: 'a.txt', path: `${prefix}a.txt`, kind: 'file', size: 1, modifiedAt: '2026-01-01T00:00:00.000Z' },
        { name: 'sub', path: `${prefix}sub`, kind: 'directory', size: 0, modifiedAt: '2026-01-01T00:00:00.000Z' },
      ],
    }),
  );
};

function realBrowser(): FileBrowser {
  return createFilettoClient({ baseUrl: '', fetch: fakeFetch }).createFileBrowser();
}

function realTrash(): Trash {
  return createFilettoClient({ baseUrl: '', fetch: fakeFetch }).createTrash();
}

interface FakeState {
  readonly label: string;
}

interface FakeStoreMembers {
  getState(): FakeState;
  subscribe(listener: (state: FakeState) => void): () => void;
  /** An operation: replaces the state with a new object and notifies the listeners */
  rename(label: string): void;
  /** A set of props that depends on the state */
  getListProps(): { readonly role: 'listbox'; readonly 'data-label': string; onKeyDown(): void };
  getBreadcrumbs(): ReadonlyArray<{ readonly name: string; readonly path: string }>;
}

interface FakeStore {
  readonly store: FakeStoreMembers;
  listenerCount(): number;
}

function fakeStore(label = 'first'): FakeStore {
  let state: FakeState = { label };
  const listeners = new Set<(state: FakeState) => void>();
  return {
    store: {
      getState: () => state,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      rename(next) {
        state = { label: next };
        for (const listener of [...listeners]) {
          try {
            listener(state);
          } catch {
            // same promise as the core store
          }
        }
      },
      getListProps: () => ({ role: 'listbox', 'data-label': state.label, onKeyDown: () => undefined }),
      getBreadcrumbs: () => [{ name: state.label, path: state.label }],
    },
    listenerCount: () => listeners.size,
  };
}

/** The names of the members that are functions (taken from the object, not from a list in this test). */
function functionNames(store: object): string[] {
  const members = store as Members;
  return Object.keys(members).filter((key) => typeof members[key] === 'function');
}

function isPropsGetter(name: string): boolean {
  return name.startsWith('get') && name.endsWith('Props');
}

interface Snapshot {
  readonly keys: string[];
  readonly members: Map<string, unknown>;
}

function snapshot(store: object): Snapshot {
  const members = store as Members;
  const keys = Object.keys(members);
  return { keys, members: new Map(keys.map((key) => [key, members[key]])) };
}

function expectUntouched(store: object, before: Snapshot): void {
  const members = store as Members;
  expect(Object.keys(members)).toEqual(before.keys);
  for (const key of before.keys) expect(members[key], key).toBe(before.members.get(key));
}

interface Call {
  readonly label: string;
  readonly name: string;
  readonly args: readonly unknown[];
}

/** Calls of every props getter of the FileBrowser, with arguments taken from its state (after `navigate('docs')`). */
function browserCalls(browser: FileBrowser): Call[] {
  const entries = browser.getState().entries;
  const file = entries.find((entry) => entry.kind === 'file');
  const directory = entries.find((entry) => entry.kind === 'directory');
  if (file === undefined || directory === undefined) throw new Error('偽物の応答から、ファイルとディレクトリの行を作れていません');
  return [
    { label: 'getListProps()', name: 'getListProps', args: [] },
    { label: 'getRowProps(ファイル)', name: 'getRowProps', args: [file] },
    { label: 'getRowProps(ディレクトリ)', name: 'getRowProps', args: [directory] },
    { label: 'getBreadcrumbProps(0)', name: 'getBreadcrumbProps', args: [0] },
    { label: 'getBreadcrumbProps(1)', name: 'getBreadcrumbProps', args: [1] },
    { label: "getActionProps('up')", name: 'getActionProps', args: ['up'] },
    { label: "getActionProps('refresh')", name: 'getActionProps', args: ['refresh'] },
    { label: 'getRemoveProps(ファイル)', name: 'getRemoveProps', args: [file] },
  ];
}

/** Calls of every props getter of the Trash, with arguments taken from its state (after `load()`). */
function trashCalls(trash: Trash): Call[] {
  const item = trash.getState().items[0];
  if (item === undefined) throw new Error('偽物の応答から、ゴミ箱の項目を作れていません');
  return [{ label: 'getRestoreProps(項目)', name: 'getRestoreProps', args: [item] }];
}

function invoke(target: object, call: Call): unknown {
  const member = (target as Members)[call.name];
  if (typeof member !== 'function') throw new Error(`${call.name} は関数ではありません`);
  return (member as (...args: readonly unknown[]) => unknown)(...call.args);
}

interface Framework {
  readonly name: string;
  /** Wraps the store the way a user of the framework does on Node. `dispose` ends the scope the wrapper lives in. */
  readonly use: <Store extends StoreLike>(store: Store) => { readonly wrapped: Wrapped<Store>; dispose(): void };
  readonly convertName: string;
  readonly convert: (props: object) => Props;
}

const FRAMEWORKS: readonly Framework[] = [
  {
    name: '@filetto/vue',
    use: (store) => {
      const scope = effectScope();
      const wrapped = scope.run(() => useVueFiletto(store));
      if (wrapped === undefined) throw new Error('effectScope.run returned nothing');
      return { wrapped, dispose: () => scope.stop() };
    },
    convertName: 'toVueProps',
    convert: (props) => toVueProps(props),
  },
  {
    name: '@filetto/svelte',
    // Promise 6: on Node, Svelte's effects are not run. The function is called outside of any effect.
    use: (store) => ({ wrapped: useSvelteFiletto(store), dispose: () => undefined }),
    convertName: 'toSvelteProps',
    convert: (props) => toSvelteProps(props),
  },
];

describe.each(FRAMEWORKS)('$name: useFiletto', ({ name, use, convertName, convert }) => {
  /** Promise 3: the same set of keys; values that are not handlers are equal; the keys of the handlers hold functions. */
  function expectConverted(actual: unknown, coreProps: unknown, label: string): void {
    if (coreProps === null || typeof coreProps !== 'object') throw new Error(`${label}: コアの戻り値がオブジェクトではありません`);
    const expected = convert(coreProps);
    expect(actual !== null && typeof actual === 'object' && !Array.isArray(actual), label).toBe(true);
    const result = actual as Props;

    expect(Object.keys(result).sort(), label).toEqual(Object.keys(expected).sort());
    for (const key of Object.keys(expected)) {
      if (typeof expected[key] === 'function') expect(typeof result[key], `${label} ${key}`).toBe('function');
      else expect(result[key], `${label} ${key}`).toEqual(expected[key]);
    }
  }

  it(`F-004/AC-31 ${name}: useFiletto は関数である`, () => {
    expect(typeof (name === '@filetto/vue' ? useVueFiletto : useSvelteFiletto)).toBe('function');
  });

  describe.each([
    { kind: 'FileBrowser', create: realBrowser as () => FileBrowser | Trash, minimum: ['navigate', 'up', 'refresh', 'select', 'remove', 'getBreadcrumbs', 'getListProps'] },
    { kind: 'Trash', create: realTrash as () => FileBrowser | Trash, minimum: ['load', 'restore', 'getRestoreProps'] },
  ])('$kind', ({ kind, create, minimum }) => {
    it(`F-004/AC-31 [約束 1] ${name}: 戻り値は、渡した ${kind} の関数であるメンバーのすべてを、同じ名前の関数として持つ`, () => {
      const store = create();
      const names = functionNames(store);
      // The list taken from the object is not empty, and holds the operations of the core
      expect(names).toEqual(expect.arrayContaining(['getState', 'subscribe', ...minimum]));

      const { wrapped, dispose } = use(store);

      const members = wrapped as unknown as Members;
      for (const member of names) {
        expect(member in members, member).toBe(true);
        expect(typeof members[member], member).toBe('function');
      }
      dispose();
    });

    it(`F-004/AC-31 [約束 1] ${name}: 渡した ${kind} を書き換えない(渡す前後で、キーと各メンバーの参照が同じ)`, async () => {
      const store = create();
      const before = snapshot(store);

      const { wrapped, dispose } = use(store);
      expectUntouched(store, before);

      // Still the same after the wrapper was read and an operation was called through it
      void wrapped.state;
      void wrapped.getState();
      if ('navigate' in wrapped) await wrapped.navigate('docs');
      else await wrapped.load();
      void wrapped.state;
      expectUntouched(store, before);

      dispose();
      expectUntouched(store, before);
    });

    it(`F-004/AC-31 [約束 2] ${name}: 戻り値の state は、渡した ${kind} のいまの状態と同じ参照で、状態が変わった後は新しい状態`, async () => {
      const store = create();
      const initial = store.getState();
      const { wrapped, dispose } = use(store);

      expect(wrapped.state).toBe(initial);

      if ('navigate' in store) await store.navigate('docs');
      else await store.load();

      expect(store.getState()).not.toBe(initial);
      expect(wrapped.state).toBe(store.getState());
      expect(wrapped.state).not.toBe(initial);
      dispose();
    });

    it(`F-004/AC-31 [約束 4] ${name}: 戻り値の getState() は、渡した ${kind} のものと等しい`, async () => {
      const store = create();
      const { wrapped, dispose } = use(store);

      expect(wrapped.getState()).toEqual(store.getState());

      if ('navigate' in store) await store.navigate('docs');
      else await store.load();

      expect(wrapped.getState()).toEqual(store.getState());
      dispose();
    });
  });

  it(`F-004/AC-31 [約束 1] ${name}: 戻り値の navigate('docs') の後、渡した FileBrowser の状態の path が 'docs' で、一覧が入っている`, async () => {
    const store = realBrowser();
    const { wrapped, dispose } = use(store);
    expect(store.getState().path).toBe('');

    await wrapped.navigate('docs');

    expect(store.getState().path).toBe('docs');
    expect(store.getState().entries.map((entry) => entry.path)).toEqual(['docs/a.txt', 'docs/sub']);
    expect(wrapped.state).toBe(store.getState());
    dispose();
  });

  it(`F-004/AC-31 [約束 1] ${name}: 戻り値の select(パス) の後、渡した FileBrowser の状態の selectedPath がそのパス`, async () => {
    const store = realBrowser();
    await store.navigate('docs');
    const { wrapped, dispose } = use(store);

    wrapped.select('docs/a.txt');

    expect(store.getState().selectedPath).toBe('docs/a.txt');
    expect(wrapped.state.selectedPath).toBe('docs/a.txt');
    dispose();
  });

  it(`F-004/AC-31 [約束 1] ${name}: 戻り値の load() の後、渡した Trash の状態に項目が入っている`, async () => {
    const store = realTrash();
    const { wrapped, dispose } = use(store);
    expect(store.getState().items).toEqual([]);

    await wrapped.load();

    expect(store.getState().items.map((item) => item.id)).toEqual(['item-1']);
    expect(wrapped.state).toBe(store.getState());
    dispose();
  });

  it(`F-004/AC-31 [約束 3] ${name}: FileBrowser の、名前が get で始まり Props で終わる関数の戻り値は、${convertName} を通したものと同じキーと値(ハンドラのキーの値は関数)`, async () => {
    const store = realBrowser();
    await store.navigate('docs/sub');
    const { wrapped, dispose } = use(store);
    const calls = browserCalls(store);
    // Every props getter the store has is called at least once (the list of getters is taken from the store)
    const getters = functionNames(store).filter(isPropsGetter);
    expect(getters.length).toBeGreaterThan(0);
    expect([...new Set(calls.map((call) => call.name))].sort()).toEqual([...getters].sort());

    for (const call of calls) expectConverted(invoke(wrapped, call), invoke(store, call), call.label);

    // Also after the state changed (a row is selected: aria-selected・aria-activedescendant differ)
    const row = calls.find((call) => call.label === 'getRowProps(ファイル)');
    if (row === undefined) throw new Error('getRowProps(ファイル) の呼び出しがありません');
    const before = invoke(wrapped, row) as Props;
    store.select((row.args[0] as { path: string }).path);
    const after = invoke(wrapped, row) as Props;
    expect(before['aria-selected']).toBe(false);
    expect(after['aria-selected']).toBe(true);
    for (const call of calls) expectConverted(invoke(wrapped, call), invoke(store, call), `選択の後の ${call.label}`);
    dispose();
  });

  it(`F-004/AC-31 [約束 3] ${name}: Trash の、名前が get で始まり Props で終わる関数の戻り値は、${convertName} を通したものと同じキーと値(ハンドラのキーの値は関数)`, async () => {
    const store = realTrash();
    await store.load();
    const { wrapped, dispose } = use(store);
    const calls = trashCalls(store);
    const getters = functionNames(store).filter(isPropsGetter);
    expect(getters.length).toBeGreaterThan(0);
    expect([...new Set(calls.map((call) => call.name))].sort()).toEqual([...getters].sort());

    for (const call of calls) expectConverted(invoke(wrapped, call), invoke(store, call), call.label);
    dispose();
  });

  it(`F-004/AC-31 [約束 3] ${name}: 戻り値の属性の組には、コアの 3 種類のハンドラ(クリック・ダブルクリック・キーボード操作)が、${convertName} の読み替えた名前で在る`, async () => {
    const store = realBrowser();
    await store.navigate('docs');
    const { wrapped, dispose } = use(store);
    const translated = convert({ onClick: () => undefined, onDoubleClick: () => undefined, onKeyDown: () => undefined });
    const expectedKeys = Object.keys(translated).sort();

    const found = new Set<string>();
    for (const call of browserCalls(store)) {
      const props = invoke(wrapped, call) as Props;
      for (const key of Object.keys(props)) if (typeof props[key] === 'function') found.add(key);
    }

    expect([...found].sort()).toEqual(expect.arrayContaining(expectedKeys));
    dispose();
  });

  it(`F-004/AC-31 [約束 4] ${name}: 戻り値の getBreadcrumbs() は、渡した FileBrowser のものと等しい(読み替えない)`, async () => {
    const store = realBrowser();
    const { wrapped, dispose } = use(store);

    expect(wrapped.getBreadcrumbs()).toEqual(store.getBreadcrumbs());

    await store.navigate('docs/sub');

    expect(store.getBreadcrumbs().map((crumb) => crumb.path)).toEqual(['', 'docs', 'docs/sub']);
    expect(wrapped.getBreadcrumbs()).toEqual(store.getBreadcrumbs());
    dispose();
  });

  it(`F-004/AC-31 [約束 1〜4] ${name}: 偽物のストア: 操作・state・属性の組・パンくずが、渡したストアのとおりに働き、渡したストアは元のまま`, () => {
    const fake = fakeStore();
    const before = snapshot(fake.store);
    const { wrapped, dispose } = use(fake.store);

    for (const member of functionNames(fake.store)) expect(typeof (wrapped as unknown as Members)[member], member).toBe('function');
    expect(wrapped.state).toBe(fake.store.getState());
    expectConverted(wrapped.getListProps(), fake.store.getListProps(), 'getListProps()');
    expect(wrapped.getBreadcrumbs()).toEqual([{ name: 'first', path: 'first' }]);

    wrapped.rename('second');

    expect(fake.store.getState()).toEqual({ label: 'second' });
    expect(wrapped.state).toBe(fake.store.getState());
    expect(wrapped.getState()).toEqual({ label: 'second' });
    expectConverted(wrapped.getListProps(), fake.store.getListProps(), '変化の後の getListProps()');
    expect((wrapped.getListProps() as Props)['data-label']).toBe('second');
    expect(wrapped.getBreadcrumbs()).toEqual([{ name: 'second', path: 'second' }]);
    expectUntouched(fake.store, before);
    dispose();
  });
});

describe('@filetto/vue: useFiletto の反応性', () => {
  /** Runs `read` in a synchronous effect inside a scope, and counts the runs. */
  function track<Store extends StoreLike>(store: Store, read: (wrapped: Wrapped<Store>) => void): { runs(): number; stop(): void; wrapped: Wrapped<Store> } {
    const scope = effectScope();
    let count = 0;
    const wrapped = scope.run(() => {
      const created = useVueFiletto(store);
      watchEffect(
        () => {
          read(created);
          count += 1;
        },
        { flush: 'sync' },
      );
      return created;
    });
    if (wrapped === undefined) throw new Error('effectScope.run returned nothing');
    return { runs: () => count, stop: () => scope.stop(), wrapped };
  }

  it('F-004/AC-32 [約束 5] 偽物のストア: 効果の中で state を読んでいると、状態が変わるたびに効果が走り直し、読んだ値は新しい状態', () => {
    const fake = fakeStore();
    const seen: FakeState[] = [];
    const tracked = track(fake.store, (wrapped) => seen.push(wrapped.state));
    expect(tracked.runs()).toBe(1);
    expect(seen.at(-1)).toBe(fake.store.getState());

    fake.store.rename('second');
    const afterFirst = tracked.runs();
    expect(afterFirst).toBeGreaterThan(1);
    expect(seen.at(-1)).toBe(fake.store.getState());
    expect(seen.at(-1)).toEqual({ label: 'second' });

    fake.store.rename('third');
    expect(tracked.runs()).toBeGreaterThan(afterFirst);
    expect(seen.at(-1)).toEqual({ label: 'third' });

    tracked.stop();
  });

  it('F-004/AC-32 [約束 5] 偽物のストア: 効果の中で getListProps() だけを読んでいても、状態が変わるたびに効果が走り直し、読んだ属性の組は新しい状態のもの', () => {
    const fake = fakeStore();
    const seen: unknown[] = [];
    const tracked = track(fake.store, (wrapped) => seen.push((wrapped.getListProps() as Props)['data-label']));
    expect(tracked.runs()).toBe(1);
    expect(seen.at(-1)).toBe('first');

    fake.store.rename('second');
    const afterFirst = tracked.runs();
    expect(afterFirst).toBeGreaterThan(1);
    expect(seen.at(-1)).toBe('second');

    fake.store.rename('third');
    expect(tracked.runs()).toBeGreaterThan(afterFirst);
    expect(seen.at(-1)).toBe('third');

    tracked.stop();
  });

  it('F-004/AC-32 [約束 5] 偽物のストア: 効果の中で getBreadcrumbs() だけを読んでいても、状態が変わるたびに効果が走り直し、読んだパンくずは新しい状態のもの', () => {
    const fake = fakeStore();
    const seen: unknown[] = [];
    const tracked = track(fake.store, (wrapped) => seen.push(wrapped.getBreadcrumbs()));
    expect(tracked.runs()).toBe(1);
    expect(seen.at(-1)).toEqual([{ name: 'first', path: 'first' }]);

    fake.store.rename('second');
    const afterFirst = tracked.runs();
    expect(afterFirst).toBeGreaterThan(1);
    expect(seen.at(-1)).toEqual([{ name: 'second', path: 'second' }]);

    fake.store.rename('third');
    expect(tracked.runs()).toBeGreaterThan(afterFirst);
    expect(seen.at(-1)).toEqual([{ name: 'third', path: 'third' }]);

    tracked.stop();
  });

  it('F-004/AC-32 [約束 5] 偽物のストア: 戻り値の操作で状態を変えても、state を読んでいる効果が走り直す', () => {
    const fake = fakeStore();
    const tracked = track(fake.store, (wrapped) => void wrapped.state);
    expect(tracked.runs()).toBe(1);

    tracked.wrapped.rename('second');

    expect(tracked.runs()).toBeGreaterThan(1);
    tracked.stop();
  });

  it.each([
    { reads: 'state', read: (wrapped: Wrapped<FileBrowser>): unknown => wrapped.state },
    { reads: 'getListProps()', read: (wrapped: Wrapped<FileBrowser>): unknown => wrapped.getListProps() },
    { reads: 'getBreadcrumbs()', read: (wrapped: Wrapped<FileBrowser>): unknown => wrapped.getBreadcrumbs() },
  ])('F-004/AC-32 [約束 5] コアのストア: 効果の中で $reads だけを読んでいると、navigate で状態が変わった後、効果が走り直している', async ({ read }) => {
    const store = realBrowser();
    const tracked = track(store, (wrapped) => void read(wrapped));
    expect(tracked.runs()).toBe(1);

    await store.navigate('docs');

    expect(store.getState().path).toBe('docs');
    const afterNavigate = tracked.runs();
    expect(afterNavigate).toBeGreaterThan(1);

    store.select('docs/a.txt');

    expect(tracked.runs()).toBeGreaterThan(afterNavigate);
    tracked.stop();
  });

  it('F-004/AC-32 [約束 5] コアのストア: 効果の中で getRowProps(行) だけを読んでいると、選択が変わった後、効果が走り直し、aria-selected が替わっている', async () => {
    const store = realBrowser();
    await store.navigate('docs');
    const entry = store.getState().entries[0];
    if (entry === undefined) throw new Error('偽物の応答から、行を作れていません');
    const seen: unknown[] = [];
    const tracked = track(store, (wrapped) => seen.push((wrapped.getRowProps(entry) as unknown as Props)['aria-selected']));
    expect(seen).toEqual([false]);

    store.select(entry.path);

    expect(tracked.runs()).toBeGreaterThan(1);
    expect(seen.at(-1)).toBe(true);
    tracked.stop();
  });

  it('F-004/AC-32 [約束 5] 偽物のストア: effectScope を stop すると、コアのストアの購読が解除され、効果は走り直さない', () => {
    const fake = fakeStore();
    const tracked = track(fake.store, (wrapped) => {
      void wrapped.state;
      void wrapped.getListProps();
      void wrapped.getBreadcrumbs();
    });
    fake.store.rename('second');
    const before = tracked.runs();
    expect(before).toBeGreaterThan(1);

    tracked.stop();

    expect(fake.listenerCount()).toBe(0);
    fake.store.rename('third');
    expect(tracked.runs()).toBe(before);
  });

  it('F-004/AC-32 [約束 5] 偽物のストア: 効果を置かずに包んだだけでも、effectScope を stop すると、購読が残らない', () => {
    const fake = fakeStore();
    const scope = effectScope();
    scope.run(() => useVueFiletto(fake.store));

    scope.stop();

    expect(fake.listenerCount()).toBe(0);
  });
});

describe('@filetto/svelte: useFiletto を効果の外で呼ぶ', () => {
  it('F-004/AC-31 [約束 6] 偽物のストア: 効果の外で呼び、state・属性の組・パンくずを読み、操作を呼んでも、例外にならない', () => {
    const fake = fakeStore();

    expect(() => {
      const wrapped = useSvelteFiletto(fake.store);
      void wrapped.state;
      void wrapped.getState();
      void wrapped.getListProps();
      void wrapped.getBreadcrumbs();
      wrapped.rename('second');
      void wrapped.state;
      void wrapped.getListProps();
      void wrapped.getBreadcrumbs();
    }).not.toThrow();
    expect(fake.store.getState()).toEqual({ label: 'second' });
  });

  it('F-004/AC-31 [約束 6] コアのストア: 効果の外で呼び、state・属性の組・パンくずを読み、操作を呼んでも、例外にならない', async () => {
    const browser = realBrowser();
    const trash = realTrash();
    let wrappedBrowser: Wrapped<FileBrowser> | undefined;
    let wrappedTrash: Wrapped<Trash> | undefined;

    expect(() => {
      wrappedBrowser = useSvelteFiletto(browser);
      wrappedTrash = useSvelteFiletto(trash);
      void wrappedBrowser.state;
      void wrappedBrowser.getListProps();
      void wrappedBrowser.getBreadcrumbs();
      void wrappedBrowser.getActionProps('up');
      void wrappedTrash.state;
    }).not.toThrow();

    await expect(wrappedBrowser?.navigate('docs')).resolves.toBeUndefined();
    await expect(wrappedTrash?.load()).resolves.toBeUndefined();
    expect(wrappedBrowser?.state).toBe(browser.getState());
    expect(wrappedTrash?.state).toBe(trash.getState());
    expect(() => {
      for (const entry of wrappedBrowser?.state.entries ?? []) void wrappedBrowser?.getRowProps(entry);
      for (const item of wrappedTrash?.state.items ?? []) void wrappedTrash?.getRestoreProps(item);
    }).not.toThrow();
  });
});

describe('useFiletto の戻り値の型(利用者の書き方)', () => {
  // The assignments with a type annotation are the check: they fail the type check (tsc --noEmit) if the type of `state` is lost.
  it('F-004/AC-31 [型] @filetto/vue: useFiletto(client.createFileBrowser())・(client.createTrash()) の state に、コアの状態の型が付く', async () => {
    const client = createFilettoClient({ baseUrl: '', fetch: fakeFetch });
    const scope = effectScope();
    const wrapped = scope.run(() => ({ browser: useVueFiletto(client.createFileBrowser()), trash: useVueFiletto(client.createTrash()) }));
    if (wrapped === undefined) throw new Error('effectScope.run returned nothing');
    await wrapped.browser.navigate('docs');
    await wrapped.trash.load();

    const path: string = wrapped.browser.state.path;
    const entries: readonly FileEntry[] = wrapped.browser.state.entries;
    const items: readonly TrashItem[] = wrapped.trash.state.items;

    expect(path).toBe('docs');
    expect(entries.map((entry) => entry.path)).toEqual(['docs/a.txt', 'docs/sub']);
    expect(items.map((item) => item.id)).toEqual(['item-1']);
    scope.stop();
  });

  it('F-004/AC-31 [型] @filetto/svelte: useFiletto(client.createFileBrowser())・(client.createTrash()) の state に、コアの状態の型が付く', async () => {
    const client = createFilettoClient({ baseUrl: '', fetch: fakeFetch });
    const browser = useSvelteFiletto(client.createFileBrowser());
    const trash = useSvelteFiletto(client.createTrash());
    await browser.navigate('docs');
    await trash.load();

    const path: string = browser.state.path;
    const entries: readonly FileEntry[] = browser.state.entries;
    const items: readonly TrashItem[] = trash.state.items;

    expect(path).toBe('docs');
    expect(entries.map((entry) => entry.path)).toEqual(['docs/a.txt', 'docs/sub']);
    expect(items.map((item) => item.id)).toEqual(['item-1']);
  });
});
