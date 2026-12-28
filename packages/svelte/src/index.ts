import { createSubscriber } from 'svelte/reactivity';

/** コアのストアの形(@filetto/core の FileBrowser・Trash のどちらも満たす) */
export interface FilettoStore<State> {
  getState(): State;
  subscribe(listener: (state: State) => void): () => void;
}

/** Svelte のストアの約束(登録した時点でいまの値を 1 回渡し、以後は変わるたびに渡す。戻り値は解除) */
export interface Readable<State> {
  subscribe(run: (state: State) => void): () => void;
}

/**
 * コアのストアを、Svelte のストアの約束に合わせる($store で読める)。Svelte への依存は無い。
 * 操作(navigate・remove など)と属性の組(getRowProps など)は、渡したストアを直接呼ぶ。
 */
export function toReadable<State>(store: FilettoStore<State>): Readable<State> {
  return {
    subscribe(run) {
      run(store.getState());
      return store.subscribe(run);
    },
  };
}

/** onDoubleClick のように、名前を小文字にしただけでは出来事の名前にならないもの */
const EVENT_NAMES: Readonly<Record<string, string>> = { onDoubleClick: 'dblclick' };

/**
 * コアの属性の組(getRowProps などの戻り値)を、要素へ展開したときにハンドラが呼ばれる形へ直す。
 * ハンドラ(on で始まるキーの関数)のキーだけを、Svelte 5 が出来事として登録する名前へ読み替える
 * (onClick → onclick、onKeyDown → onkeydown、onDoubleClick → ondblclick)。ほかの属性は、名前も値も変えない。
 */
export function toSvelteProps(props: object): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props) as [string, unknown][]) {
    if (typeof value === 'function' && key.startsWith('on')) result[`on${EVENT_NAMES[key] ?? key.slice(2).toLowerCase()}`] = value;
    else result[key] = value;
  }
  return result;
}

/** 属性の組を返す関数の名前の形(コアの約束: get で始まり Props で終わる) */
const PROPS_GETTER = /^get.+Props$/;

/**
 * コアのストアを包んで返す。操作は同じ名前でそのまま呼べる。
 * - 属性の組を返す関数(get…Props)の戻り値は、要素へそのまま展開できる形(toSvelteProps を通した形)になる
 * - state と、get で始まる関数を読んだテンプレート・効果は、状態が変わると再実行される
 * Svelte の反応性へは svelte/reactivity の createSubscriber でつなぐ(Svelte のコンパイラを通さずに読める)。
 * 購読は、読んでいる効果が在る間だけ張られる。
 */
export function useFiletto<Store extends { getState(): unknown; subscribe(listener: never): () => void }>(
  store: Store,
): Store & { readonly state: ReturnType<Store['getState']> } {
  const subscribable = store as unknown as FilettoStore<unknown>;
  const track = createSubscriber((update) => subscribable.subscribe(() => update()));
  return new Proxy(store, {
    get(target, key) {
      if (key === 'state') {
        track();
        return subscribable.getState();
      }
      const value = (target as Record<PropertyKey, unknown>)[key];
      if (typeof value !== 'function' || typeof key !== 'string') return value;
      const call = value as (...args: unknown[]) => unknown;
      if (PROPS_GETTER.test(key)) {
        return (...args: unknown[]) => {
          track();
          return toSvelteProps(call.apply(target, args) as object);
        };
      }
      if (key.startsWith('get')) {
        return (...args: unknown[]) => {
          track();
          return call.apply(target, args);
        };
      }
      return call.bind(target);
    },
  }) as Store & { readonly state: ReturnType<Store['getState']> };
}
