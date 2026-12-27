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
