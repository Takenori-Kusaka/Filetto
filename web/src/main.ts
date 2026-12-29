// 参照実装の入口。Filetto のコアと、素の JS のアダプタの公開の API だけを使う。
// この画面は、写して自分のアプリに合わせて直すための見本でもある。
import { createFilettoClient } from '@filetto/core';
import { element } from './dom';
import { mountFileList } from './file-list';
import { MESSAGES } from './messages';
import { mountSearchView } from './search-view';
import { mountTrashView } from './trash-view';

/**
 * REST API の場所。この画面は、REST API と同じ場所(ベースパスの直下)から配られるので、
 * ページの URL から求める。逆プロキシでサブパスの下に置かれても、そのまま働く。
 */
function apiBase(): string {
  return new URL('.', document.baseURI).pathname.replace(/\/$/, '');
}

type ViewName = 'search' | 'files' | 'trash';

const container = document.getElementById('app');
if (container !== null) {
  const client = createFilettoClient({ baseUrl: apiBase() });
  const browser = client.createFileBrowser();
  const trash = client.createTrash();
  const search = client.createDocumentSearch();

  // 画面の切り替え
  const views = element('nav', { class: 'views', 'aria-label': MESSAGES.viewsLabel });
  const searchButton = element('button', { type: 'button' }, MESSAGES.searchView);
  const filesButton = element('button', { type: 'button' }, MESSAGES.filesView);
  const trashButton = element('button', { type: 'button' }, MESSAGES.trashView);
  views.append(searchButton, filesButton, trashButton);

  // 操作の結果の知らせ。完全削除の予告には使わない
  const status = element('p', { class: 'status', role: 'status' });
  const announce = (text: string): void => {
    status.textContent = text;
  };

  // 誤りの表示は 1 つ。表示している画面の誤りだけを出す
  const alert = element('p', { class: 'error', role: 'alert' });
  const errors = { search: '', files: '', trash: '' };
  let active: ViewName = 'search';
  const showError = (view: ViewName, text: string): void => {
    errors[view] = text;
    alert.textContent = errors[active];
  };

  const searchView = element('section', { class: 'view' });
  const filesView = element('section', { class: 'view' });
  const trashView = element('section', { class: 'view' });
  container.append(views, status, alert, searchView, filesView, trashView);

  mountSearchView(searchView, search, { announce, showError: (text) => showError('search', text) });
  mountFileList(filesView, browser, { announce, showError: (text) => showError('files', text) });
  mountTrashView(trashView, trash, { announce, showError: (text) => showError('trash', text) });

  const show = (view: ViewName): void => {
    active = view;
    alert.textContent = errors[view];
    searchView.hidden = view !== 'search';
    filesView.hidden = view !== 'files';
    trashView.hidden = view !== 'trash';
    for (const [button, name] of [
      [searchButton, 'search'],
      [filesButton, 'files'],
      [trashButton, 'trash'],
    ] as const) {
      if (name === view) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
  };
  searchButton.addEventListener('click', () => show('search'));
  filesButton.addEventListener('click', () => {
    show('files');
    void browser.refresh();
  });
  trashButton.addEventListener('click', () => {
    show('trash');
    void trash.load();
  });

  show('search');
  void browser.navigate('');
}
