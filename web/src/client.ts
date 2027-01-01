// Filetto のコアの入口と、内容(プレビュー・ダウンロード・共有)の URL。
// REST API を直接呼ぶのは内容の取得だけで、一覧と操作はすべてコアを通す(F-006 基準 33)。
import { createFilettoClient } from '@filetto/core';
import type { FileEntry } from '@filetto/core';

/** この画面は REST API と同じ場所から配られるので、ページの URL から求める。逆プロキシのサブパスの下でも働く */
export const BASE = new URL('.', document.baseURI).pathname.replace(/\/$/, '');
export const client = createFilettoClient({ baseUrl: BASE });
/** ゴミ箱と操作は、どのタブからも同じものを見る */
export const trash = client.createTrash();
export const operations = client.createFileOperations();
/** 検索できるようになるのを待っているファイルの数。これも 1 つを分け合う */
export const readiness = client.createReadiness();

/** フォルダーの中の一覧を 1 回だけ取得する。取得できなければ空 */
export async function listFolder(path: string): Promise<readonly FileEntry[]> {
  const browser = client.createFileBrowser();
  await browser.navigate(path);
  return browser.getState().error === null ? browser.getState().entries : [];
}

export interface Folder {
  readonly path: string;
  readonly name: string;
  readonly folders: readonly Folder[];
}

// shortcut: フォルダーの木を毎回すべて読む。フォルダーが数千を超えて遅くなったら、開いた所だけを読む形にする
export async function loadFolders(path = '', name = ''): Promise<Folder> {
  const below = (await listFolder(path)).filter((entry) => entry.kind === 'directory');
  return { path, name, folders: await Promise.all(below.map((entry) => loadFolders(entry.path, entry.name))) };
}

export const contentUrl = (id: string): string => `${BASE}/api/documents/${encodeURIComponent(id)}/content`;
export const pdfUrl = (id: string): string => `${BASE}/api/documents/${encodeURIComponent(id)}/pdf`;
export const thumbnailUrl = (id: string): string => `${BASE}/api/documents/${encodeURIComponent(id)}/thumbnail`;

/**
 * その版が、いまの内容と同じか。分からなければ false。
 * 内容や文字を読むと利用の記録に残るので、記録に残らない表示用の PDF で尋ねる。PDF を作れない形式でも、版の違いは先に判定される
 */
export async function isCurrent(id: string, revision: string): Promise<boolean> {
  try {
    const response = await fetch(`${pdfUrl(id)}?revision=${encodeURIComponent(revision)}`);
    if (response.ok) void response.body?.cancel();
    return response.ok || ((await response.json()) as { error: { code: string } }).error.code === 'no-preview';
  } catch {
    return false;
  }
}

/** 1 回に読む字数。サーバーの上限の既定より少なくする */
export const TEXT_LENGTH = 4000;

/** 読み取った文字の先頭。まだ無ければ空文字 */
export async function readText(id: string): Promise<string> {
  try {
    const response = await fetch(`${BASE}/api/documents/${encodeURIComponent(id)}/text?start=0&length=${TEXT_LENGTH}`);
    return response.ok ? ((await response.json()) as { text: string }).text : '';
  } catch {
    return '';
  }
}
