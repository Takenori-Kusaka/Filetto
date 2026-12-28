// コアのストアが公開する関数の名前の約束(F-004 基準 33): 属性の組を返す関数の名前は `get` で始まり `Props` で終わり、
// その形の名前の関数は属性の組だけを返す。アダプタ(Vue・Svelte の useFiletto)は、この名前の形だけを頼りに読み替える。
import { describe, expect, it } from 'vitest';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type { FileBrowser, FilettoClientOptions, Trash } from '../../packages/core/src/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;
type Members = Record<string, unknown>;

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

/** The names of the members that are functions (taken from the object, not from a list in this test). */
function functionNames(store: object): string[] {
  const members = store as Members;
  return Object.keys(members).filter((key) => typeof members[key] === 'function');
}

function isPropsGetter(name: string): boolean {
  return name.startsWith('get') && name.endsWith('Props');
}

/** The keys of `value` that hold a function */
function functionKeys(value: object): string[] {
  const record = value as Members;
  return Object.keys(record).filter((key) => typeof record[key] === 'function');
}

/** Whether `value` is, or holds at any depth, an object with a function under a key that starts with `on`. */
function holdsHandler(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  if (!Array.isArray(value) && functionKeys(value).some((key) => key.startsWith('on'))) return true;
  return Object.values(value as Members).some((inner) => holdsHandler(inner, seen));
}

interface Subject {
  readonly kind: string;
  readonly store: object;
  /** name of a props getter → the sets of arguments it is called with (each is valid for the present state) */
  readonly calls: Readonly<Record<string, ReadonlyArray<{ label: string; args: readonly unknown[] }>>>;
}

async function browserSubject(): Promise<Subject> {
  const browser: FileBrowser = createFilettoClient({ baseUrl: '', fetch: fakeFetch }).createFileBrowser();
  await browser.navigate('docs/sub');
  const entries = browser.getState().entries;
  const file = entries.find((entry) => entry.kind === 'file');
  const directory = entries.find((entry) => entry.kind === 'directory');
  if (file === undefined || directory === undefined) throw new Error('偽物の応答から、ファイルとディレクトリの行を作れていません');
  browser.select(file.path);
  return {
    kind: 'FileBrowser',
    store: browser,
    calls: {
      getListProps: [{ label: '()', args: [] }],
      getRowProps: [
        { label: '(選ばれたファイル)', args: [file] },
        { label: '(ディレクトリ)', args: [directory] },
      ],
      getBreadcrumbProps: browser.getBreadcrumbs().map((_crumb, index) => ({ label: `(${index})`, args: [index] })),
      getActionProps: [
        { label: "('up')", args: ['up'] },
        { label: "('refresh')", args: ['refresh'] },
      ],
      getRemoveProps: [
        { label: '(ファイル)', args: [file] },
        { label: '(ディレクトリ)', args: [directory] },
      ],
    },
  };
}

async function trashSubject(): Promise<Subject> {
  const trash: Trash = createFilettoClient({ baseUrl: '', fetch: fakeFetch }).createTrash();
  await trash.load();
  const item = trash.getState().items[0];
  if (item === undefined) throw new Error('偽物の応答から、ゴミ箱の項目を作れていません');
  return { kind: 'Trash', store: trash, calls: { getRestoreProps: [{ label: '(項目)', args: [item] }] } };
}

const SUBJECTS: ReadonlyArray<{ kind: string; create: () => Promise<Subject> }> = [
  { kind: 'FileBrowser', create: browserSubject },
  { kind: 'Trash', create: trashSubject },
];

/** The members that are not props getters and that this test calls (the operations are not called) */
const READERS = ['getState', 'getBreadcrumbs'];

describe.each(SUBJECTS)('コアの $kind の関数の名前と戻り値', ({ kind, create }) => {
  it(`F-004/AC-33 [約束 7a] ${kind}: 名前が get で始まり Props で終わる関数が 1 つ以上在り、この試験がそのすべてを呼ぶ引数を持つ`, async () => {
    const { store, calls } = await create();

    const getters = functionNames(store).filter(isPropsGetter);

    expect(getters.length).toBeGreaterThan(0);
    // A getter added to the core later fails here until this test knows the arguments to call it with
    expect(Object.keys(calls).sort()).toEqual([...getters].sort());
    for (const name of getters) expect(calls[name]?.length ?? 0, name).toBeGreaterThan(0);
  });

  it(`F-004/AC-33 [約束 7a] ${kind}: 名前が get で始まり Props で終わる関数の戻り値は、配列でないオブジェクトで、値が関数のキーはすべて on で始まる`, async () => {
    const { store, calls } = await create();
    const members = store as Members;
    const getters = functionNames(store).filter(isPropsGetter);
    expect(getters.length).toBeGreaterThan(0);

    for (const name of getters) {
      const getter = members[name] as (...args: readonly unknown[]) => unknown;
      for (const { label, args } of calls[name] ?? []) {
        const result = getter(...args);

        expect(result !== null && typeof result === 'object', `${name}${label} はオブジェクト`).toBe(true);
        expect(Array.isArray(result), `${name}${label} は配列でない`).toBe(false);
        const offending = functionKeys(result as object).filter((key) => !key.startsWith('on'));
        expect(offending, `${name}${label} の、値が関数で on で始まらないキー`).toEqual([]);
      }
    }
  });

  it(`F-004/AC-33 [約束 7b] ${kind}: それ以外の名前の関数のうち getState・getBreadcrumbs の戻り値には、on で始まるキーに関数を持つオブジェクトが無い`, async () => {
    const { store } = await create();
    const members = store as Members;
    const others = functionNames(store).filter((name) => !isPropsGetter(name));
    expect(others).toContain('getState');

    const called: string[] = [];
    for (const name of others.filter((other) => READERS.includes(other))) {
      const result = (members[name] as () => unknown)();
      called.push(name);

      expect(holdsHandler(result), `${name}() の戻り値が、on で始まるキーに関数を持つ`).toBe(false);
    }
    expect(called).toContain('getState');
    if (kind === 'FileBrowser') expect(called).toContain('getBreadcrumbs');
  });
});

describe('この試験の検査そのもの', () => {
  it('F-004/AC-33 [約束 7b] on で始まるキーに関数を持つオブジェクトを、入れ子・配列の中でも見つける', () => {
    expect(holdsHandler({ onClick: () => undefined })).toBe(true);
    expect(holdsHandler([{ name: 'a', props: { onKeyDown: () => undefined } }])).toBe(true);
    expect(holdsHandler({ entries: [{ name: 'a' }], onClick: 'zzq-text', error: null })).toBe(false);
    expect(holdsHandler([{ name: '', path: '' }])).toBe(false);
  });
});
