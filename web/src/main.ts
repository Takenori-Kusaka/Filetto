// 参照実装の入口。Filetto のコアと、素の JS のアダプタの公開の API だけを使う。
// この画面は、写して自分のアプリに合わせて直すための見本でもある。
import { createFilettoClient } from '@filetto/core';
import { mountFileList } from './file-list';

/**
 * REST API の場所。この画面は、REST API と同じ場所(ベースパスの直下)から配られるので、
 * ページの URL から求める。逆プロキシでサブパスの下に置かれても、そのまま働く。
 */
function apiBase(): string {
  return new URL('.', document.baseURI).pathname.replace(/\/$/, '');
}

const container = document.getElementById('app');
if (container !== null) {
  const client = createFilettoClient({ baseUrl: apiBase() });
  const browser = client.createFileBrowser();
  mountFileList(container, browser);
  void browser.navigate('');
}
