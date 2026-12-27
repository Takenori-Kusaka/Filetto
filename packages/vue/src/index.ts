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
