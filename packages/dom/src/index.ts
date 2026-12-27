/// <reference lib="dom" />

/** コアのストアの形(@filetto/core の FileBrowser・Trash のどちらも満たす) */
export interface FilettoStore<State> {
  getState(): State;
  subscribe(listener: (state: State) => void): () => void;
}

/**
 * 登録した時点で render をいまの状態で 1 回呼び、以後は状態が変わるたびに呼ぶ。戻り値は解除。
 * render の失敗で、購読と、ほかの処理を止めない。
 */
export function bind<State>(store: FilettoStore<State>, render: (state: State) => void): () => void {
  const run = (state: State): void => {
    try {
      render(state);
    } catch {
      // 描画の失敗は、次の状態の変化でやり直せる
    }
  };
  run(store.getState());
  return store.subscribe(run);
}

/** onDoubleClick のように、名前を小文字にしただけでは出来事の名前にならないもの */
const EVENT_NAMES: Readonly<Record<string, string>> = { onDoubleClick: 'dblclick' };

/**
 * 属性の組(コアの getRowProps などの戻り値)を要素へ当てる。戻り値は、当てたハンドラを外す関数。
 * - on で始まる関数: 出来事のリスナーとして登録する(onClick → click、onKeyDown → keydown、onDoubleClick → dblclick)
 * - aria- で始まる boolean: 'true' / 'false' の属性にする
 * - それ以外の boolean(disabled): true なら空の属性を付け、false なら外す
 * - undefined・null: その属性を外す
 * - tabIndex は tabindex に、そのほかの文字列・数値は同じ名前の属性にする
 */
export function applyProps(element: Element, props: object): () => void {
  const removers: (() => void)[] = [];
  for (const [key, value] of Object.entries(props) as [string, unknown][]) {
    if (typeof value === 'function' && key.startsWith('on')) {
      const name = EVENT_NAMES[key] ?? key.slice(2).toLowerCase();
      const listener = value as EventListener;
      element.addEventListener(name, listener);
      removers.push(() => element.removeEventListener(name, listener));
      continue;
    }
    const attribute = key === 'tabIndex' ? 'tabindex' : key;
    if (value === undefined || value === null) element.removeAttribute(attribute);
    else if (typeof value === 'boolean') {
      if (attribute.startsWith('aria-')) element.setAttribute(attribute, String(value));
      else if (value) element.setAttribute(attribute, '');
      else element.removeAttribute(attribute);
    } else element.setAttribute(attribute, String(value));
  }
  return () => {
    for (const remove of removers) remove();
  };
}
