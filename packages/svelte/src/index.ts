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
