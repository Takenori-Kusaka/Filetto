import * as fs from 'node:fs';
import * as path from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { effectScope, watch } from 'vue';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type { FileBrowser, FileBrowserState, FilettoClientOptions, Trash, TrashState } from '../../packages/core/src/index.js';
import * as domAdapter from '../../packages/dom/src/index.js';
import { applyProps, bind } from '../../packages/dom/src/index.js';
import * as reactAdapter from '../../packages/react/src/index.js';
import { useFilettoStore as useReactStore } from '../../packages/react/src/index.js';
import * as svelteAdapter from '../../packages/svelte/src/index.js';
import { toReadable } from '../../packages/svelte/src/index.js';
import * as vueAdapter from '../../packages/vue/src/index.js';
import { useFilettoStore as useVueStore } from '../../packages/vue/src/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;

const PACKAGES = path.resolve(import.meta.dirname, '..', '..', 'packages');

interface FakeState {
  readonly label: string;
}

interface FakeStore {
  readonly store: {
    getState(): FakeState;
    subscribe(listener: (state: FakeState) => void): () => void;
  };
  /** Replaces the state with a new object and notifies the listeners (a throwing listener is swallowed, like the core store). */
  set(label: string): void;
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
    },
    set(next) {
      state = { label: next };
      for (const listener of [...listeners]) {
        try {
          listener(state);
        } catch {
          // same promise as the core store
        }
      }
    },
    listenerCount: () => listeners.size,
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A fetch that answers every listing with one file of the requested directory, and the trash with one item. */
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
      entries: [{ name: 'a.txt', path: `${prefix}a.txt`, kind: 'file', size: 1, modifiedAt: '2026-01-01T00:00:00.000Z' }],
    }),
  );
};

function realBrowser(): FileBrowser {
  return createFilettoClient({ baseUrl: '', fetch: fakeFetch }).createFileBrowser();
}

function realTrash(): Trash {
  return createFilettoClient({ baseUrl: '', fetch: fakeFetch }).createTrash();
}

function readPackage(name: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(PACKAGES, name, 'package.json'), 'utf8')) as Record<string, unknown>;
}

function keysOf(value: unknown): string[] {
  return value !== null && typeof value === 'object' ? Object.keys(value).sort() : [];
}

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, dirent.name);
    if (dirent.isDirectory()) found.push(...sourceFiles(absolute));
    else found.push(absolute);
  }
  return found;
}

describe('アダプタ(@filetto/react・@filetto/vue・@filetto/svelte・@filetto/dom)', () => {
  describe('[1] svelte: toReadable', () => {
    it('F-004/AC-12 [1] 偽物のストア: 登録した時点でいまの状態で 1 回呼び、変わるたびに新しい状態で呼び、解除の後は呼ばず、購読も解除する', () => {
      const fake = fakeStore();
      const initial = fake.store.getState();
      const run = vi.fn<(state: FakeState) => void>();

      const unsubscribe = toReadable(fake.store).subscribe(run);

      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]?.[0]).toBe(initial);

      fake.set('second');
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls[1]?.[0]).toBe(fake.store.getState());
      expect(run.mock.calls[1]?.[0]).toEqual({ label: 'second' });

      fake.set('third');
      expect(run).toHaveBeenCalledTimes(3);
      expect(run.mock.calls[2]?.[0]).toEqual({ label: 'third' });

      unsubscribe();
      expect(fake.listenerCount()).toBe(0);
      fake.set('fourth');
      expect(run).toHaveBeenCalledTimes(3);
    });

    it('F-004/AC-12 [1] コアのストア: 登録した時点でいまの状態で 1 回呼び、変わるたびに新しい状態で呼び、解除の後は呼ばない', async () => {
      const browser = realBrowser();
      const initial = browser.getState();
      const run = vi.fn<(state: FileBrowserState) => void>();

      const unsubscribe = toReadable(browser).subscribe(run);

      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]?.[0]).toBe(initial);

      await browser.navigate('docs');
      expect(run.mock.calls.length).toBeGreaterThan(1);
      expect(run.mock.lastCall?.[0]).toBe(browser.getState());
      expect(run.mock.lastCall?.[0].path).toBe('docs');

      unsubscribe();
      const before = run.mock.calls.length;
      await browser.navigate('');
      expect(browser.getState().path).toBe('');
      expect(run).toHaveBeenCalledTimes(before);
    });
  });

  describe('[2] svelte: svelte への依存は svelte/reactivity だけ', () => {
    it('F-004/AC-31 [2] package.json の peerDependencies に svelte が在り、dependencies には無い', () => {
      const manifest = readPackage('svelte');

      expect(keysOf(manifest['peerDependencies'])).toContain('svelte');
      expect(keysOf(manifest['dependencies'])).not.toContain('svelte');
    });

    it("F-004/AC-31 [2] packages/svelte/src のファイルが import してよい svelte のモジュールは 'svelte/reactivity' だけで、.svelte・.svelte.ts・.svelte.js のファイルが無い", () => {
      const files = sourceFiles(path.join(PACKAGES, 'svelte', 'src'));
      expect(files.length).toBeGreaterThan(0);

      // Every module specifier that is `svelte` itself or starts with `svelte/` (static import, re-export, dynamic import, require)
      const imported = files.flatMap((file) => {
        const code = fs.readFileSync(file, 'utf8');
        const found = [
          ...code.matchAll(/\bfrom\s*['"](svelte(?:\/[^'"]*)?)['"]/g),
          ...code.matchAll(/\bimport\s*\(?\s*['"](svelte(?:\/[^'"]*)?)['"]/g),
          ...code.matchAll(/\brequire\s*\(\s*['"](svelte(?:\/[^'"]*)?)['"]/g),
        ];
        return found.map((match) => ({ file: path.basename(file), module: match[1] }));
      });
      expect(imported.filter(({ module }) => module !== 'svelte/reactivity')).toEqual([]);

      // Readable without the compiler of Svelte
      expect(files.map((file) => path.basename(file)).filter((file) => /\.svelte(\.ts|\.js)?$/.test(file))).toEqual([]);
    });
  });

  describe('[3] dom: bind', () => {
    it('F-004/AC-12 [3] 偽物のストア: 登録した時点で 1 回呼び、変わるたびに呼び、解除の後は呼ばず、購読も解除する', () => {
      const fake = fakeStore();
      const initial = fake.store.getState();
      const render = vi.fn<(state: FakeState) => void>();

      const unbind = bind(fake.store, render);

      expect(render).toHaveBeenCalledTimes(1);
      expect(render.mock.calls[0]?.[0]).toBe(initial);

      fake.set('second');
      expect(render).toHaveBeenCalledTimes(2);
      expect(render.mock.calls[1]?.[0]).toBe(fake.store.getState());

      fake.set('third');
      expect(render).toHaveBeenCalledTimes(3);
      expect(render.mock.calls[2]?.[0]).toEqual({ label: 'third' });

      unbind();
      expect(fake.listenerCount()).toBe(0);
      fake.set('fourth');
      expect(render).toHaveBeenCalledTimes(3);
    });

    it('F-004/AC-12 [3] コアのストア: 登録した時点で 1 回呼び、変わるたびに呼び、解除の後は呼ばない', async () => {
      const browser = realBrowser();
      const initial = browser.getState();
      const render = vi.fn<(state: FileBrowserState) => void>();

      const unbind = bind(browser, render);

      expect(render).toHaveBeenCalledTimes(1);
      expect(render.mock.calls[0]?.[0]).toBe(initial);

      await browser.navigate('docs');
      expect(render.mock.calls.length).toBeGreaterThan(1);
      expect(render.mock.lastCall?.[0]).toBe(browser.getState());

      unbind();
      const before = render.mock.calls.length;
      await browser.navigate('');
      expect(render).toHaveBeenCalledTimes(before);
    });

    it('F-004/AC-12 [3] 偽物のストア: render が例外を投げても、bind と、その後の状態の変化は例外を外へ出さない', () => {
      const fake = fakeStore();
      const render = vi.fn<(state: FakeState) => void>(() => {
        throw new Error('zzq render failed');
      });

      let unbind: (() => void) | undefined;
      expect(() => {
        unbind = bind(fake.store, render);
      }).not.toThrow();
      expect(render).toHaveBeenCalledTimes(1);

      expect(() => fake.set('second')).not.toThrow();
      expect(render).toHaveBeenCalledTimes(2);

      expect(typeof unbind).toBe('function');
      unbind?.();
      expect(fake.listenerCount()).toBe(0);
    });

    it('F-004/AC-12 [3] コアのストア: render が例外を投げても、bind と、その後の操作は例外を外へ出さない', async () => {
      const browser = realBrowser();
      const render = vi.fn<(state: FileBrowserState) => void>(() => {
        throw new Error('zzq render failed');
      });

      expect(() => bind(browser, render)).not.toThrow();
      expect(render).toHaveBeenCalledTimes(1);

      await expect(browser.navigate('docs')).resolves.toBeUndefined();
      expect(browser.getState().path).toBe('docs');
      expect(render.mock.calls.length).toBeGreaterThan(1);
    });
  });

  describe('[4] vue: useFilettoStore', () => {
    it('F-004/AC-12 [4] 偽物のストア: value がいまの状態の ref を返し、変わると value が新しい状態になり、scope の stop で購読を解除する', () => {
      const fake = fakeStore();
      const initial = fake.store.getState();
      const seen: FakeState[] = [];
      const scope = effectScope();

      const state = scope.run(() => {
        const reference = useVueStore(fake.store);
        watch(reference, (value) => seen.push(value), { flush: 'sync' });
        return reference;
      });
      if (state === undefined) throw new Error('effectScope.run returned nothing');

      expect(state.value).toBe(initial);

      fake.set('second');
      expect(state.value).toBe(fake.store.getState());
      expect(state.value).toEqual({ label: 'second' });
      expect(seen).toEqual([{ label: 'second' }]);

      fake.set('third');
      expect(state.value).toEqual({ label: 'third' });
      expect(seen).toEqual([{ label: 'second' }, { label: 'third' }]);

      scope.stop();
      expect(fake.listenerCount()).toBe(0);
    });

    it('F-004/AC-12 [4] コアのストア: 変わると value が新しい状態になり、scope の stop の後は変わらない', async () => {
      const browser = realBrowser();
      const initial = browser.getState();
      const seen: FileBrowserState[] = [];
      const scope = effectScope();

      const state = scope.run(() => {
        const reference = useVueStore(browser);
        watch(reference, (value) => seen.push(value), { flush: 'sync' });
        return reference;
      });
      if (state === undefined) throw new Error('effectScope.run returned nothing');

      expect(state.value).toBe(initial);

      await browser.navigate('docs');
      expect(state.value).toBe(browser.getState());
      expect(state.value.path).toBe('docs');
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.at(-1)).toBe(browser.getState());

      scope.stop();
      const stopped = state.value;
      await browser.navigate('');
      expect(browser.getState().path).toBe('');
      expect(state.value).toBe(stopped);
    });
  });

  describe('[5] react: useFilettoStore', () => {
    it('F-004/AC-12 [5] useFilettoStore は関数である', () => {
      expect(typeof useReactStore).toBe('function');
    });

    it('F-004/AC-12 [5] 偽物のストア: renderToString で、いまの状態を描いた HTML を返す', () => {
      const fake = fakeStore('zzq-first');
      const View = () => createElement('p', null, useReactStore(fake.store).label);

      expect(renderToString(createElement(View))).toBe('<p>zzq-first</p>');

      fake.set('zzq-second');
      expect(renderToString(createElement(View))).toBe('<p>zzq-second</p>');
    });

    it('F-004/AC-12 [5] コアのストア: renderToString で、いまの状態を描いた HTML を返す', async () => {
      const browser = realBrowser();
      await browser.navigate('docs');
      const View = () => {
        const state = useReactStore(browser);
        return createElement('p', { 'data-path': state.path }, state.entries.map((entry) => entry.path).join(','));
      };

      expect(renderToString(createElement(View))).toBe('<p data-path="docs">docs/a.txt</p>');
    });
  });

  describe('[6] ストアを包み直さない', () => {
    interface Snapshot {
      readonly keys: string[];
      readonly members: Map<string, unknown>;
      readonly operations: string[];
    }

    /** The own keys, every member by reference, and the names of the members that are functions. */
    function snapshot(store: object): Snapshot {
      const record = store as Record<string, unknown>;
      const keys = Object.keys(record);
      return {
        keys,
        members: new Map(keys.map((key) => [key, record[key]])),
        operations: keys.filter((key) => typeof record[key] === 'function'),
      };
    }

    function expectUntouched(store: object, before: Snapshot): void {
      const record = store as Record<string, unknown>;
      expect(Object.keys(record)).toEqual(before.keys);
      for (const key of before.keys) expect(record[key], key).toBe(before.members.get(key));
      for (const name of before.operations) expect(typeof record[name], name).toBe('function');
    }

    type AnyStore = FileBrowser | Trash;
    type AnyState = FileBrowserState | TrashState;
    interface Generic {
      getState(): AnyState;
      subscribe(listener: (state: AnyState) => void): () => void;
    }

    const stores: ReadonlyArray<{ kind: string; create: () => AnyStore; minimum: readonly string[] }> = [
      { kind: 'FileBrowser', create: realBrowser, minimum: ['navigate', 'remove'] },
      { kind: 'Trash', create: realTrash, minimum: ['load', 'restore'] },
    ];

    const adapters: ReadonlyArray<{ adapter: string; use: (store: Generic) => void }> = [
      {
        adapter: 'react(useFilettoStore)',
        use: (store) => {
          const View = () => createElement('p', null, String(useReactStore(store).loading));
          renderToString(createElement(View));
        },
      },
      {
        adapter: 'vue(useFilettoStore)',
        use: (store) => {
          const scope = effectScope();
          scope.run(() => useVueStore(store));
          scope.stop();
        },
      },
      {
        adapter: 'svelte(toReadable)',
        use: (store) => {
          const unsubscribe = toReadable(store).subscribe(() => undefined);
          unsubscribe();
        },
      },
      {
        adapter: 'dom(bind)',
        use: (store) => {
          const unbind = bind(store, () => undefined);
          unbind();
        },
      },
    ];

    for (const { kind, create, minimum } of stores) {
      for (const { adapter, use } of adapters) {
        it(`F-004/AC-13 [6] ${adapter} へ渡した後も、同じ ${kind} のオブジェクトがコアの操作のすべてを持つ(キーと各メンバーの参照が同じ)`, () => {
          const store = create();
          const before = snapshot(store);
          expect(before.operations).toEqual(expect.arrayContaining(['getState', 'subscribe', ...minimum]));

          use(store as Generic);

          expectUntouched(store, before);
        });
      }
    }
  });

  describe('[7] 公開の名前', () => {
    it.each([
      { name: '@filetto/react', module: reactAdapter as Record<string, unknown>, expected: ['useFilettoStore'] },
      { name: '@filetto/vue', module: vueAdapter as Record<string, unknown>, expected: ['toVueProps', 'useFiletto', 'useFilettoStore'] },
      { name: '@filetto/svelte', module: svelteAdapter as Record<string, unknown>, expected: ['toReadable', 'toSvelteProps', 'useFiletto'] },
      { name: '@filetto/dom', module: domAdapter as Record<string, unknown>, expected: ['applyProps', 'bind'] },
    ])('F-004/AC-13 [7] $name の値の export は $expected だけ', ({ module, expected }) => {
      expect(Object.keys(module).sort()).toEqual(expected);
      for (const name of expected) expect(typeof module[name], name).toBe('function');
    });
  });

  describe('[8] dom: applyProps', () => {
    it('F-004/AC-12 [8] applyProps は関数である(要素への当たり方は、ブラウザの試験で確かめる)', () => {
      expect(typeof applyProps).toBe('function');
    });
  });

  describe('[9] package.json', () => {
    it.each([
      { directory: 'react', name: '@filetto/react', peers: ['@filetto/core', 'react'] },
      { directory: 'vue', name: '@filetto/vue', peers: ['@filetto/core', 'vue'] },
      { directory: 'svelte', name: '@filetto/svelte', peers: ['@filetto/core', 'svelte'] },
      { directory: 'dom', name: '@filetto/dom', peers: ['@filetto/core'] },
    ])('F-004/AC-13 [9] packages/$directory: name は $name、private、dependencies は無いか空、peerDependencies は $peers だけ', ({ directory, name, peers }) => {
      const manifest = readPackage(directory);

      expect(manifest['name']).toBe(name);
      expect(manifest['private']).toBe(true);
      expect(keysOf(manifest['dependencies'])).toEqual([]);
      expect(keysOf(manifest['peerDependencies'])).toEqual(peers);
    });
  });
});
