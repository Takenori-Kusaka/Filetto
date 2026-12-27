/**
 * 状態の入れ物。状態は変わるたびに新しいオブジェクトにし、変わらない間は同じ参照を返す
 * (枠組みの側が、参照の比較で再描画の要否を決められるようにする)。
 */
export interface Store<State> {
  getState(): State;
  /** 状態が変わるたびに呼ばれる。戻り値は購読の解除 */
  subscribe(listener: (state: State) => void): () => void;
  update(patch: Partial<State>): void;
}

export function createStore<State extends object>(initial: State): Store<State> {
  let state = initial;
  const listeners = new Set<(state: State) => void>();
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update(patch) {
      state = { ...state, ...patch };
      for (const listener of [...listeners]) {
        try {
          listener(state);
        } catch {
          // 購読者の失敗で、ほかの購読者と操作を止めない
        }
      }
    },
  };
}
