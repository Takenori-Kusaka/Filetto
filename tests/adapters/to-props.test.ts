// Vue と Svelte のアダプタが、コアの属性の組を、その枠組みの要素へ展開できる形へ読み替える関数(F-004 基準 30)。
// 要素へ展開したときにハンドラが呼ばれることは、ブラウザの試験(tests/e2e/adapters.test.ts)で確かめる。
import { describe, expect, it } from 'vitest';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type { FilettoClientOptions } from '../../packages/core/src/index.js';
import { toSvelteProps } from '../../packages/svelte/src/index.js';
import { toVueProps } from '../../packages/vue/src/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;
type Props = Record<string, unknown>;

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

/** The real sets of props of the core, by the name of the getter. */
async function coreProps(): Promise<ReadonlyArray<{ getter: string; props: Props }>> {
  const client = createFilettoClient({ baseUrl: '', fetch: fakeFetch });
  const browser = client.createFileBrowser();
  const trash = client.createTrash();
  await browser.navigate('docs');
  await trash.load();
  const entries = browser.getState().entries;
  const items = trash.getState().items;
  const file = entries.find((entry) => entry.kind === 'file');
  const directory = entries.find((entry) => entry.kind === 'directory');
  const item = items[0];
  if (file === undefined || directory === undefined || item === undefined) throw new Error('偽物の応答から、行とゴミ箱の項目を作れていません');

  const sets: Array<{ getter: string; props: object }> = [
    { getter: 'getListProps()', props: browser.getListProps() },
    { getter: 'getRowProps(ファイル)', props: browser.getRowProps(file) },
    { getter: 'getRowProps(ディレクトリ)', props: browser.getRowProps(directory) },
    { getter: 'getBreadcrumbProps(0)', props: browser.getBreadcrumbProps(0) },
    { getter: "getActionProps('up')", props: browser.getActionProps('up') },
    { getter: 'getRemoveProps(ファイル)', props: browser.getRemoveProps(file) },
    { getter: 'getRestoreProps(項目)', props: trash.getRestoreProps(item) },
  ];
  return sets.map(({ getter, props }) => ({ getter, props: props as Props }));
}

interface Framework {
  readonly name: string;
  readonly fn: string;
  readonly convert: (props: object) => Props;
  /** The key of the core → the key the framework registers as a DOM event */
  readonly renamed: Readonly<Record<string, string>>;
  /** Keys of the core that must not remain in the result */
  readonly gone: readonly string[];
  /** A key of a handler that was not converted to the form of the framework */
  readonly unconverted: RegExp;
}

const FRAMEWORKS: readonly Framework[] = [
  {
    name: '@filetto/vue',
    fn: 'toVueProps',
    convert: (props) => toVueProps(props),
    renamed: { onClick: 'onClick', onKeyDown: 'onKeydown', onDoubleClick: 'onDblclick', onFocus: 'onFocus', onPointerDown: 'onPointerdown' },
    gone: ['onKeyDown', 'onDoubleClick', 'onPointerDown'],
    // `on`, an upper-case letter, and one more upper-case letter after it
    unconverted: /^on[A-Z].*[A-Z]/,
  },
  {
    name: '@filetto/svelte',
    fn: 'toSvelteProps',
    convert: (props) => toSvelteProps(props),
    renamed: { onClick: 'onclick', onKeyDown: 'onkeydown', onDoubleClick: 'ondblclick', onFocus: 'onfocus', onPointerDown: 'onpointerdown' },
    gone: ['onClick', 'onKeyDown', 'onDoubleClick', 'onFocus', 'onPointerDown'],
    // `on…` with an upper-case letter anywhere
    unconverted: /^on.*[A-Z]/,
  },
];

/** The attributes of the core that are not handlers, with the values that are easy to drop (undefined・false・0). */
function attributes(): Props {
  return {
    role: 'option',
    'aria-selected': false,
    'aria-activedescendant': undefined,
    'aria-busy': false,
    'aria-disabled': true,
    id: 'filetto-row-1',
    tabIndex: 0,
    disabled: false,
    type: 'button',
    'data-kind': 'file',
  };
}

describe.each(FRAMEWORKS)('$name: $fn', ({ name, fn, convert, renamed, gone, unconverted }) => {
  it(`F-004/AC-30 ${name}: ${fn} は関数である`, () => {
    expect(typeof (fn === 'toVueProps' ? toVueProps : toSvelteProps)).toBe('function');
  });

  it.each(Object.entries(renamed).map(([from, to]) => ({ from, to })))(
    `F-004/AC-30 [約束 1] ${name}: 値が関数のキー $from を $to へ読み替え、値は同じ参照のまま`,
    ({ from, to }) => {
      const handler = (): void => undefined;

      const result = convert({ [from]: handler });

      expect(Object.keys(result)).toEqual([to]);
      expect(result[to]).toBe(handler);
    },
  );

  it(`F-004/AC-30 [約束 1] ${name}: onClick・onKeyDown・onDoubleClick を一度に渡しても、それぞれを読み替え、値は同じ参照のまま`, () => {
    const onClick = (): void => undefined;
    const onKeyDown = (): void => undefined;
    const onDoubleClick = (): void => undefined;

    const result = convert({ onClick, onKeyDown, onDoubleClick });

    expect(Object.keys(result).sort()).toEqual([renamed['onClick'], renamed['onKeyDown'], renamed['onDoubleClick']].sort());
    expect(result[renamed['onClick'] ?? '']).toBe(onClick);
    expect(result[renamed['onKeyDown'] ?? '']).toBe(onKeyDown);
    expect(result[renamed['onDoubleClick'] ?? '']).toBe(onDoubleClick);
  });

  it(`F-004/AC-30 [約束 2] ${name}: ハンドラ以外の属性は、名前も値も変えない(値が undefined・false・0 のものも残す)`, () => {
    const input = attributes();

    const result = convert(input);

    expect(Object.keys(result).sort()).toEqual(Object.keys(input).sort());
    for (const key of Object.keys(input)) {
      expect(Object.hasOwn(result, key), key).toBe(true);
      expect(result[key], key).toBe(input[key]);
    }
    expect(result).toStrictEqual(attributes());
  });

  it(`F-004/AC-30 [約束 2] ${name}: ハンドラと一緒に渡しても、ハンドラ以外の属性は、名前も値も変えない`, () => {
    const input: Props = { ...attributes(), onClick: () => undefined, onKeyDown: () => undefined, onDoubleClick: () => undefined };

    const result = convert(input);

    for (const key of Object.keys(attributes())) {
      expect(Object.hasOwn(result, key), key).toBe(true);
      expect(result[key], key).toBe(input[key]);
    }
  });

  it(`F-004/AC-30 [約束 2] ${name}: キーが on で始まっても、値が関数でないものは変えない`, () => {
    const marker = { zzq: true };
    const input: Props = { onClick: 'zzq-text', onKeyDown: undefined, onDoubleClick: 0, onFocus: false, onPointerDown: null, onZzq: marker };

    const result = convert(input);

    expect(Object.keys(result).sort()).toEqual(Object.keys(input).sort());
    for (const key of Object.keys(input)) {
      expect(Object.hasOwn(result, key), key).toBe(true);
      expect(result[key], key).toBe(input[key]);
    }
  });

  it(`F-004/AC-30 [約束 3] ${name}: 渡した属性の組を書き換えず、新しいオブジェクトを返し、キーの数は変わらない`, () => {
    const onClick = (): void => undefined;
    const onKeyDown = (): void => undefined;
    const onDoubleClick = (): void => undefined;
    const input: Props = { ...attributes(), onClick, onKeyDown, onDoubleClick };
    const keysBefore = Object.keys(input);
    const valuesBefore = new Map(keysBefore.map((key) => [key, input[key]]));

    const result = convert(input);

    expect(result).not.toBe(input);
    expect(Object.keys(input)).toEqual(keysBefore);
    for (const key of keysBefore) expect(input[key], key).toBe(valuesBefore.get(key));
    expect(Object.keys(result).length).toBe(keysBefore.length);
  });

  it(`F-004/AC-30 [約束 3] ${name}: 凍結した属性の組を渡しても例外を投げず、新しいオブジェクトを返す`, () => {
    const input = Object.freeze({ ...attributes(), onClick: () => undefined, onKeyDown: () => undefined });

    const result = convert(input);

    expect(result).not.toBe(input);
    expect(Object.keys(result).length).toBe(Object.keys(input).length);
  });

  it(`F-004/AC-30 [約束 4] ${name}: 読み替える前の名前のキー(${gone.join('・')})は、戻り値に残らない`, () => {
    const input: Props = { ...attributes() };
    for (const key of Object.keys(renamed)) input[key] = () => undefined;

    const result = convert(input);

    for (const key of gone) expect(Object.hasOwn(result, key), key).toBe(false);
  });

  it(`F-004/AC-30 [約束 5] ${name}: コアの本物の属性の組を渡すと、値が関数で、読み替え後の形でないキーが 1 つも無い`, async () => {
    const sets = await coreProps();
    // The real sets hold at least one handler of each of the three kinds, so the check below is not vacuous
    const coreHandlerKeys = new Set(sets.flatMap(({ props }) => Object.keys(props).filter((key) => typeof props[key] === 'function')));
    expect([...coreHandlerKeys].sort()).toEqual(expect.arrayContaining(['onClick', 'onDoubleClick', 'onKeyDown']));

    for (const { getter, props } of sets) {
      const result = convert(props);

      const offending = Object.keys(result).filter((key) => typeof result[key] === 'function' && unconverted.test(key));
      expect(offending, getter).toEqual([]);
    }
  });

  it(`F-004/AC-30 [約束 1〜4] ${name}: コアの本物の属性の組を渡すと、ハンドラは読み替えた名前に同じ参照で在り、それ以外は名前も値も同じで、渡した組は元のまま`, async () => {
    for (const { getter, props } of await coreProps()) {
      const keysBefore = Object.keys(props);
      const valuesBefore = new Map(keysBefore.map((key) => [key, props[key]]));

      const result = convert(props);

      expect(result, getter).not.toBe(props);
      expect(Object.keys(props), getter).toEqual(keysBefore);
      expect(Object.keys(result).length, getter).toBe(keysBefore.length);
      for (const key of keysBefore) {
        const value = valuesBefore.get(key);
        expect(props[key], `${getter} ${key}`).toBe(value);
        if (typeof value === 'function' && key.startsWith('on')) {
          const to = renamed[key];
          if (to === undefined) throw new Error(`${getter} のハンドラのキー ${key} の読み替え後の名前を、この試験が持っていません`);
          expect(result[to], `${getter} ${key} → ${to}`).toBe(value);
          if (to !== key) expect(Object.hasOwn(result, key), `${getter} ${key}`).toBe(false);
        } else {
          expect(Object.hasOwn(result, key), `${getter} ${key}`).toBe(true);
          expect(result[key], `${getter} ${key}`).toBe(value);
        }
      }
    }
  });
});
