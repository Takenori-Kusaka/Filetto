// ファイルの一覧の画面。コアのストア(FileBrowser)の状態を、素の DOM へ描く。
// 一覧の要素と行の要素は作り直さず使い回す(キーボードのフォーカスと、ダブルクリックの 2 回目を保つため)。
import type { FileBrowser, FileBrowserState, FileEntry } from '@filetto/core';
import { bind } from '@filetto/dom';
import { element, propsSlot } from './dom';
import { errorText, MESSAGES } from './messages';

interface Row {
  readonly node: HTMLLIElement;
  readonly apply: (props: object) => void;
}

export function mountFileList(container: HTMLElement, browser: FileBrowser): () => void {
  const toolbar = element('div', { class: 'toolbar' });
  const up = element('button', {}, MESSAGES.up);
  const refresh = element('button', {}, MESSAGES.refresh);
  const applyUp = propsSlot(up);
  const applyRefresh = propsSlot(refresh);
  toolbar.append(up, refresh);

  const breadcrumbs = element('nav', { class: 'breadcrumbs', 'aria-label': MESSAGES.breadcrumbsLabel });
  const alert = element('p', { class: 'error', role: 'alert' });
  const list = element('ul', { class: 'list', 'aria-label': MESSAGES.listLabel });
  const applyList = propsSlot(list);
  const rows = new Map<string, Row>();

  container.append(toolbar, breadcrumbs, alert, list);

  const rowFor = (entry: FileEntry): Row => {
    const existing = rows.get(entry.path);
    if (existing !== undefined) return existing;
    const node = element('li', { class: 'row' });
    const name = element('span', { class: 'name' }, entry.name);
    node.append(name);
    if (entry.kind === 'directory') node.append(element('span', { class: 'kind' }, MESSAGES.directory));
    const row: Row = { node, apply: propsSlot(node) };
    rows.set(entry.path, row);
    return row;
  };

  const render = (state: FileBrowserState): void => {
    applyUp(browser.getActionProps('up'));
    applyRefresh(browser.getActionProps('refresh'));

    // パンくずは数が少ないので、毎回作り直す
    breadcrumbs.replaceChildren(
      ...browser.getBreadcrumbs().map((crumb, index) => {
        const button = element('button', { type: 'button' }, crumb.name === '' ? MESSAGES.root : crumb.name);
        propsSlot(button)(browser.getBreadcrumbProps(index));
        return button;
      }),
    );

    alert.textContent = errorText(state.error?.code);

    applyList(browser.getListProps());
    const present = new Set(state.entries.map((entry) => entry.path));
    for (const [path, row] of rows) {
      if (present.has(path)) continue;
      row.node.remove();
      rows.delete(path);
    }
    state.entries.forEach((entry, index) => {
      const row = rowFor(entry);
      row.apply(browser.getRowProps(entry));
      if (list.children[index] !== row.node) list.insertBefore(row.node, list.children[index] ?? null);
      if (state.selectedPath === entry.path) row.node.scrollIntoView({ block: 'nearest' });
    });
  };

  return bind(browser, render);
}
