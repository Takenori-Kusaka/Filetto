// OpenAPI の文書から、コアの型のファイルの本文を作る。生成のスクリプトと、一致を確かめるテストが同じ関数を使う。
import openapiTS, { astToString } from 'openapi-typescript';

const HEADER = [
  '// @generated この型は、サーバーが出す OpenAPI の文書(packages/core/openapi.json)から生成したものです。手で編集しません。',
  '// 生成し直す: npm run openapi:types',
  '',
].join('\n');

/** document は OpenAPI 3.1 の文書(オブジェクト)。戻りは、改行を LF にそろえたファイルの本文 */
export async function renderTypes(document) {
  const ast = await openapiTS(structuredClone(document));
  return `${HEADER}\n${astToString(ast).replace(/\r\n/g, '\n')}`;
}
