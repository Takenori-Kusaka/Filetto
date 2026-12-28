import { getCurrentScope, onScopeDispose, shallowRef } from 'vue';
import type { ShallowRef } from 'vue';

/** コアのストアの形(@filetto/core の FileBrowser・Trash のどちらも満たす) */
export interface FilettoStore<State> {
  getState(): State;
  subscribe(listener: (state: State) => void): () => void;
}

/**
 * コアのストアの状態を ref として返す。効果の範囲(コンポーネント)が破棄されると、購読を解除する。
 * 操作(navigate・remove など)と属性の組(getRowProps など)は、渡したストアを直接呼ぶ。
 */
export function useFilettoStore<State>(store: FilettoStore<State>): Readonly<ShallowRef<State>> {
  const state = shallowRef(store.getState());
  const stop = store.subscribe((next) => {
    state.value = next;
  });
  if (getCurrentScope() !== undefined) onScopeDispose(stop);
  return state;
}

/** onDoubleClick のように、名前を小文字にしただけでは出来事の名前にならないもの */
const EVENT_NAMES: Readonly<Record<string, string>> = { onDoubleClick: 'dblclick' };

/**
 * コアの属性の組(getRowProps などの戻り値)を、v-bind で展開したときにハンドラが呼ばれる形へ直す。
 * ハンドラ(on で始まるキーの関数)のキーだけを、Vue が DOM の出来事として登録する名前へ読み替える
 * (onKeyDown → onKeydown、onDoubleClick → onDblclick)。ほかの属性は、名前も値も変えない。
 */
export function toVueProps(props: object): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props) as [string, unknown][]) {
    if (typeof value === 'function' && key.startsWith('on')) {
      const name = EVENT_NAMES[key] ?? key.slice(2).toLowerCase();
      result[`on${name.charAt(0).toUpperCase()}${name.slice(1)}`] = value;
    } else result[key] = value;
  }
  return result;
}

/** 属性の組を返す関数の名前の形(コアの約束: get で始まり Props で終わる) */
const PROPS_GETTER = /^get.+Props$/;

/**
 * コアのストアを包んで返す。操作は同じ名前でそのまま呼べる。
 * - 属性の組を返す関数(get…Props)の戻り値は、v-bind でそのまま展開できる形(toVueProps を通した形)になる
 * - state と、get で始まる関数を読んだテンプレート・効果は、状態が変わると再実行される
 * 効果の範囲(コンポーネント)が破棄されると、購読を解除する。
 */
export function useFiletto<Store extends { getState(): unknown; subscribe(listener: never): () => void }>(
  store: Store,
): Store & { readonly state: ReturnType<Store['getState']> } {
  const subscribable = store as unknown as FilettoStore<unknown>;
  const current = shallowRef(subscribable.getState());
  const stop = subscribable.subscribe((next) => {
    current.value = next;
  });
  if (getCurrentScope() !== undefined) onScopeDispose(stop);
  return new Proxy(store, {
    get(target, key) {
      if (key === 'state') return current.value;
      const value = (target as Record<PropertyKey, unknown>)[key];
      if (typeof value !== 'function' || typeof key !== 'string') return value;
      const call = value as (...args: unknown[]) => unknown;
      if (PROPS_GETTER.test(key)) {
        return (...args: unknown[]) => {
          void current.value;
          return toVueProps(call.apply(target, args) as object);
        };
      }
      if (key.startsWith('get')) {
        return (...args: unknown[]) => {
          void current.value;
          return call.apply(target, args);
        };
      }
      return call.bind(target);
    },
  }) as Store & { readonly state: ReturnType<Store['getState']> };
}
