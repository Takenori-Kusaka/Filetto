// 要素を作る小さな道具。文字列は必ずテキストとして入れる(HTML として解釈させない)。
import { applyProps } from '@filetto/dom';

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Readonly<Record<string, string>> = {}, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * コアの属性の組を、同じ要素へ当て直せるようにする。
 * 当て直すたびに、前回のハンドラを外してから新しい組を当てる(ハンドラが積み重ならない)。
 */
export function propsSlot(target: Element): (props: object) => void {
  let release: (() => void) | undefined;
  return (props) => {
    release?.();
    release = applyProps(target, props);
  };
}
