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
