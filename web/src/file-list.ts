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

export interface FileListOptions {
  /** 操作の結果の知らせ(削除できた、など)を出す */
  readonly announce: (text: string) => void;
  /** この画面の誤りの文言を出す(誤りが無ければ空文字) */
  readonly showError: (text: string) => void;
}

export function mountFileList(container: HTMLElement, browser: FileBrowser, options: FileListOptions): () => void {
  const toolbar = element('div', { class: 'toolbar' });
  const up = element('button', {}, MESSAGES.up);
  const refresh = element('button', {}, MESSAGES.refresh);
  const remove = element('button', { type: 'button' }, MESSAGES.remove);
  const applyUp = propsSlot(up);
  const applyRefresh = propsSlot(refresh);
  toolbar.append(up, refresh, remove);

  const breadcrumbs = element('nav', { class: 'breadcrumbs', 'aria-label': MESSAGES.breadcrumbsLabel });
  const list = element('ul', { class: 'list', 'aria-label': MESSAGES.listLabel });
  const applyList = propsSlot(list);
  const rows = new Map<string, Row>();

  container.append(toolbar, breadcrumbs, list);

  /** 選ばれているファイル。行が選ばれていない間と、フォルダが選ばれている間は undefined */
  const selectedFile = (): FileEntry | undefined => {
    const state = browser.getState();
    return state.entries.find((entry) => entry.path === state.selectedPath && entry.kind === 'file');
  };

  // 削除は、ゴミ箱への移動。確認を挟まない(ゴミ箱の画面から戻せる)
  const removeSelected = async (): Promise<void> => {
    const entry = selectedFile();
    if (entry === undefined || browser.getState().loading) return;
    await browser.remove(entry.path);
    if (browser.getState().error === null) options.announce(MESSAGES.removed(entry.name));
  };
  remove.addEventListener('click', () => {
    // 押した後、ボタンは無効になる。フォーカスを一覧へ移して、キーボードの操作を続けられるようにする
    list.focus();
    void removeSelected();
  });
  list.addEventListener('keydown', (event) => {
    if (event.key !== 'Delete') return;
    event.preventDefault();
    void removeSelected();
  });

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
    remove.disabled = selectedFile() === undefined || state.loading;

    // パンくずは数が少ないので、毎回作り直す
    breadcrumbs.replaceChildren(
      ...browser.getBreadcrumbs().map((crumb, index) => {
        const button = element('button', { type: 'button' }, crumb.name === '' ? MESSAGES.root : crumb.name);
        propsSlot(button)(browser.getBreadcrumbProps(index));
        return button;
      }),
    );

    options.showError(errorText(state.error?.code));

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
