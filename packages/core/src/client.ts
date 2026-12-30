import type { components } from './api-types.js';
import { createDocumentSearch } from './search.js';
import type { DocumentSearch } from './search.js';
import { createFileBrowser } from './file-browser.js';
import type { FileBrowser } from './file-browser.js';
import { createFileOperations } from './file-operations.js';
import type { FileOperations } from './file-operations.js';
import { createTrash } from './trash.js';
import type { Trash } from './trash.js';
import { createVersionList } from './version-list.js';
import type { VersionList } from './version-list.js';

/**
 * Filetto のコアの入口。見た目を持たず、状態と操作だけを持つ(F-004 基準 1・10)。
 * REST API の要求と応答の型は、サーバーが出す OpenAPI の文書から生成したもの(api-types.ts)を使う(基準 15)。
 */

export interface FilettoClientOptions {
  /** REST API の場所。同一オリジンのパス('/filetto'。'' はルート)か、絶対 URL('http://localhost:8787') */
  readonly baseUrl: string;
  /**
   * 省略は globalThis.fetch(呼ぶ時点のもの)。渡すとアップロードもこれで送る(その間の進み具合は、ファイルごとになる)。
   * body は JSON の文字列か、アップロードの Blob。文字列だけを受ける型で書いた関数も渡せるように、any にしている
   */
  readonly fetch?: (input: string, init?: { method?: string; headers?: Record<string, string>; body?: any }) => Promise<Response>;
}

/** 誤り。利用者へ見せる文言は持たず、コードだけを返す */
export interface FilettoError {
  readonly code: string;
}

export type FileEntry = Readonly<components['schemas']['Entry']>;

export interface FilettoClient {
  createFileBrowser(): FileBrowser;
  createTrash(): Trash;
  createDocumentSearch(): DocumentSearch;
  createFileOperations(): FileOperations;
  createVersionList(): VersionList;
}

/** REST API を呼んだ結果。応答を読めたら body、読めなければ誤りのコード */
export type ApiResult = { readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly code: string };

/** baseUrl からの相対の場所(例 '/api/files?path=docs')を呼ぶ。例外を投げない */
export type ApiCall = (method: 'GET' | 'POST' | 'DELETE', location: string, json?: unknown) => Promise<ApiResult>;

/** 内容をそのまま送る。例外を投げない */
export type ApiUpload = (location: string, content: Blob, onProgress: (loaded: number) => void) => Promise<ApiResult>;

/** 接続に失敗したときのコード */
export const ERROR_NETWORK = 'network';
/** 応答が約束の形でないときのコード */
export const ERROR_INVALID_RESPONSE = 'invalid-response';

function errorCodeOf(body: unknown): string {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === 'string' ? code : ERROR_INVALID_RESPONSE;
}

export function createFilettoClient(options: FilettoClientOptions): FilettoClient {
  const base = options.baseUrl.replace(/\/+$/, '');
  const request = async (location: string, init?: { method: string; headers?: Record<string, string>; body?: string | Blob }): Promise<ApiResult> => {
    let response: Response;
    try {
      const send = options.fetch ?? (globalThis.fetch as unknown as NonNullable<FilettoClientOptions['fetch']>);
      response = await (init === undefined ? send(`${base}${location}`) : send(`${base}${location}`, init));
    } catch {
      return { ok: false, code: ERROR_NETWORK };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { ok: false, code: ERROR_INVALID_RESPONSE };
    }
    return response.ok ? { ok: true, body } : { ok: false, code: errorCodeOf(body) };
  };
  const call: ApiCall = (method, location, json) => {
    if (json !== undefined) return request(location, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) });
    return method === 'GET' ? request(location) : request(location, { method });
  };
  const binary = { 'Content-Type': 'application/octet-stream' };
  const upload: ApiUpload =
    options.fetch !== undefined
      ? (location, content) => request(location, { method: 'POST', headers: binary, body: content })
      : // fetch では送った量が分からないので、XMLHttpRequest を使う
        (location, content, onProgress) =>
          new Promise((resolve) => {
            const sending = new XMLHttpRequest();
            sending.open('POST', `${base}${location}`);
            sending.setRequestHeader('Content-Type', binary['Content-Type']);
            sending.upload.onprogress = (event) => onProgress(event.loaded);
            sending.onerror = () => resolve({ ok: false, code: ERROR_NETWORK });
            sending.onabort = sending.onerror;
            sending.onload = () => {
              let body: unknown;
              try {
                body = JSON.parse(sending.responseText);
              } catch {
                resolve({ ok: false, code: ERROR_INVALID_RESPONSE });
                return;
              }
              resolve(sending.status >= 200 && sending.status < 300 ? { ok: true, body } : { ok: false, code: errorCodeOf(body) });
            };
            sending.send(content);
          });

  return {
    createFileBrowser: () => createFileBrowser(call),
    createTrash: () => createTrash(call),
    createDocumentSearch: () => createDocumentSearch(call, base),
    createFileOperations: () => createFileOperations(call, upload),
    createVersionList: () => createVersionList(call, base),
  };
}
