// REST API の契約(OpenAPI の文書)と、そこから生成したコアの型を作り直す。
//   npm run openapi:types   (先にビルドし、dist/ のアプリから文書を取り出す。サーバーは起動しない)
// 書き出すもの:
//   packages/core/openapi.json        サーバーが GET /api/openapi.json で返す文書の写し
//   packages/core/src/api-types.ts    その文書から生成した型(tools/openapi/render.mjs)
// API を変えたら、これを流して差分をコミットする。流し忘れると tests/core/api-contract.test.ts が落ちる。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderTypes } from '../../tools/openapi/render.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const load = (relative) => import(pathToFileURL(path.join(root, relative)).href);

const { createApp } = await load('dist/api/index.js');
const { openSourceRoot } = await load('dist/storage/index.js');

// 文書の中身は原本ディレクトリに依らない。空の一時ディレクトリを渡す
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-openapi-'));
try {
  const app = createApp({ source: await openSourceRoot(temporary) });
  const response = await app.request('/api/openapi.json', { headers: { host: 'localhost' } });
  if (response.status !== 200) throw new Error(`OpenAPI の文書を取り出せません(状態 ${response.status})`);
  const document = await response.json();
  fs.mkdirSync(path.join(root, 'packages/core/src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages/core/openapi.json'), `${JSON.stringify(document, null, 2)}\n`);
  fs.writeFileSync(path.join(root, 'packages/core/src/api-types.ts'), await renderTypes(document));
  console.log(`openapi: ${Object.keys(document.paths).length} 経路の文書と型を書き出しました`);
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
