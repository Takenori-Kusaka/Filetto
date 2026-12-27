/// <reference lib="dom" />
// 利用者のアプリに当たる最小のページ(素の JS)。アダプタの公開の形(bind・applyProps)だけを使い、
// 操作と属性の組は、コアのストアを直接呼ぶ。
import { createFilettoClient } from '@filetto/core';
import type { FileBrowserState, TrashState } from '@filetto/core';
import { applyProps, bind } from '@filetto/dom';

const client = createFilettoClient({ baseUrl: '/filetto' });
const browser = client.createFileBrowser();
const trash = client.createTrash();

function need(testId: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (element === null) throw new Error(`data-testid="${testId}" の要素が在りません`);
  return element;
}

function create(tag: string, testId: string, text: string): HTMLElement {
  const element = document.createElement(tag);
  element.dataset['testid'] = testId;
  element.textContent = text;
  return element;
}

/** 並びが変わったときだけ子を入れ替える(同じ行の要素を使い続け、ダブルクリックの途中で要素が替わらないようにする) */
function place(parent: Element, wanted: readonly Element[]): void {
  const same = parent.children.length === wanted.length && wanted.every((element, index) => parent.children[index] === element);
  if (!same) parent.replaceChildren(...wanted);
}

const breadcrumbs = need('breadcrumbs');
const up = need('up');
const error = need('error');
const loading = need('loading');
const list = need('list');
const trashList = need('trash');

interface Row {
  readonly item: HTMLElement;
  readonly remove: HTMLElement;
}

/** 前の描画で当てたハンドラを外す関数 */
let releases: Array<() => void> = [];
const rows = new Map<string, Row>();

function renderBrowser(state: FileBrowserState): void {
  for (const release of releases) release();
  releases = [];

  const crumbs = browser.getBreadcrumbs().map((crumb, index) => {
    const button = create('button', 'crumb', crumb.name === '' ? 'root' : crumb.name);
    button.setAttribute('type', 'button');
    releases.push(applyProps(button, browser.getBreadcrumbProps(index)));
    return button;
  });
  breadcrumbs.replaceChildren(...crumbs);

  releases.push(applyProps(up, browser.getActionProps('up')));
  error.textContent = state.error?.code ?? '';
  loading.textContent = String(state.loading);
  releases.push(applyProps(list, browser.getListProps()));

  const wanted = state.entries.map((entry) => {
    let row = rows.get(entry.path);
    if (row === undefined) {
      const item = document.createElement('li');
      const remove = create('button', 'remove', 'remove');
      item.append(create('span', 'name', entry.name), remove);
      row = { item, remove };
      rows.set(entry.path, row);
    }
    releases.push(applyProps(row.item, browser.getRowProps(entry)));
    releases.push(applyProps(row.remove, browser.getRemoveProps(entry)));
    return row.item;
  });
  for (const known of [...rows.keys()]) {
    if (!state.entries.some((entry) => entry.path === known)) rows.delete(known);
  }
  place(list, wanted);
}

let trashReleases: Array<() => void> = [];

function renderTrash(state: TrashState): void {
  for (const release of trashReleases) release();
  trashReleases = [];
  const items = state.items.map((entry) => {
    const item = document.createElement('li');
    const restore = create('button', 'restore', 'restore');
    trashReleases.push(applyProps(restore, trash.getRestoreProps(entry)));
    item.append(create('span', 'original-path', entry.originalPath), create('span', 'remaining-days', String(entry.remainingDays)), restore);
    return item;
  });
  trashList.replaceChildren(...items);
}

need('go-missing').addEventListener('click', () => void browser.navigate('nope'));
need('load-trash').addEventListener('click', () => void trash.load());

bind(browser, renderBrowser);
bind(trash, renderTrash);
void browser.navigate('docs');
