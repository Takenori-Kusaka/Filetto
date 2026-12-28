// ゴミ箱の画面。項目ごとに、削除前のパス・完全削除までの残日数(無期限の間は「無期限」)・復元のボタンを出す。
// 完全削除の予告は出さない(残日数の表示のほかに、急かす知らせを持たない)。
import type { Trash, TrashState } from '@filetto/core';
import { bind } from '@filetto/dom';
import { element, propsSlot } from './dom';
import { errorText, MESSAGES } from './messages';

type TrashItem = TrashState['items'][number];

export interface TrashViewOptions {
  /** 操作の結果の知らせ(復元できた、など)を出す */
  readonly announce: (text: string) => void;
  /** この画面の誤りの文言を出す(誤りが無ければ空文字) */
  readonly showError: (text: string) => void;
}

function remainingText(state: TrashState, item: TrashItem): string {
  if (state.retention === 'unlimited' || typeof item.remainingDays !== 'number') return MESSAGES.unlimited;
  return MESSAGES.remaining(item.remainingDays);
}

/** 誤りの文言。復元先に同じ名前が在る場合は、衝突したことと復元先のパスを出す */
function alertText(state: TrashState): string {
  if (state.error === null) return '';
  if (state.error.code === 'conflict') {
    const item = state.items.find((candidate) => candidate.id === state.errorItemId);
    if (item !== undefined) return MESSAGES.restoreConflict(item.originalPath);
  }
  return errorText(state.error.code);
}

export function mountTrashView(container: HTMLElement, trash: Trash, options: TrashViewOptions): () => void {
  const toolbar = element('div', { class: 'toolbar' });
  const refresh = element('button', { type: 'button' }, MESSAGES.refresh);
  refresh.addEventListener('click', () => void trash.load());
  toolbar.append(refresh);

  const empty = element('p', { class: 'empty' }, MESSAGES.trashEmpty);
  // list-style を消すと、一部のブラウザが一覧として読み上げなくなるので、role を明示する
  const list = element('ul', { class: 'list', role: 'list', 'aria-label': MESSAGES.trashLabel });
  container.append(toolbar, empty, list);

  let loaded = false;

  const restore = async (item: TrashItem): Promise<void> => {
    await trash.restore(item.id);
    if (trash.getState().error !== null) return;
    options.announce(MESSAGES.restored(item.originalPath));
    // 押したボタンは項目ごと消える。フォーカスを、残った最初の復元のボタンか「更新」へ移す
    (list.querySelector('button') ?? refresh).focus();
  };

  const render = (state: TrashState): void => {
    if (state.retention !== null) loaded = true;
    options.showError(alertText(state));
    empty.hidden = !loaded || state.items.length > 0;
    list.hidden = state.items.length === 0;
    // 項目は数が少ない前提で、毎回作り直す。フォーカスの在ったボタンは、同じ項目のボタンへ戻す
    const focusedId = document.activeElement instanceof HTMLElement ? document.activeElement.dataset['itemId'] : undefined;
    list.replaceChildren(
      ...state.items.map((item) => {
        const node = element('li', { class: 'row', role: 'listitem' });
        const button = element('button', { 'data-item-id': item.id }, MESSAGES.restore(item.originalPath));
        const { onClick: _coreClick, ...props } = trash.getRestoreProps(item);
        propsSlot(button)(props);
        button.addEventListener('click', () => void restore(item));
        node.append(element('span', { class: 'name' }, item.originalPath), element('span', { class: 'kind' }, remainingText(state, item)), button);
        return node;
      }),
    );
    if (focusedId !== undefined) list.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(focusedId)}"]`)?.focus();
  };

  return bind(trash, render);
}
