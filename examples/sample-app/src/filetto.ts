import { createFilettoClient } from '@filetto/core';

/** 逆プロキシで、このアプリのサブパスに Filetto を載せている */
export const BASE = '/filetto';
const client = createFilettoClient({ baseUrl: BASE });
export const browser = client.createFileBrowser();
export const search = client.createDocumentSearch();
export const trash = client.createTrash();

export interface Entry {
  readonly name: string;
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly size: number;
  readonly modifiedAt: string;
  readonly id?: string;
}

export interface Folder {
  readonly name: string;
  readonly path: string;
  readonly depth: number;
  readonly files: number;
}

const list = async (path: string): Promise<Entry[]> => ((await (await fetch(`${BASE}/api/files?path=${encodeURIComponent(path)}`)).json()) as { entries: Entry[] }).entries;

/** 左に出すフォルダの木。ファイルの数は、下のフォルダの分も足す */
export async function loadFolders(): Promise<Folder[]> {
  const walk = async (path: string, name: string, depth: number): Promise<Folder[]> => {
    const entries = await list(path);
    const below = await Promise.all(entries.filter((entry) => entry.kind === 'directory').map((entry) => walk(entry.path, entry.name, depth + 1)));
    const own = entries.filter((entry) => entry.kind === 'file').length;
    return [{ name, path, depth, files: own + below.reduce((sum, [top]) => sum + (top?.files ?? 0), 0) }, ...below.flat()];
  };
  return walk('', '書類', 0);
}

export async function move(from: string, to: string): Promise<string | null> {
  const response = await fetch(`${BASE}/api/files/move`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from, to }) });
  if (response.ok) return null;
  return response.status === 409 ? '同じ名前のファイルがあります' : '名前を変えられませんでした';
}

/** バージョンの一覧(詳細ウィンドウに出す) */
export interface Version { readonly versionId: string; readonly savedAt: string; readonly size: number }
export async function versionsOf(path: string): Promise<readonly Version[]> {
  const response = await fetch(`${BASE}/api/versions?path=${encodeURIComponent(path)}`);
  return response.ok ? ((await response.json()) as { versions: Version[] }).versions : [];
}

const KINDS: Readonly<Record<string, readonly [string, string, string]>> = {
  pdf: ['PDF ファイル', 'PDF', '#c8372d'], doc: ['Word 文書', 'W', '#2b5fb4'], docx: ['Word 文書', 'W', '#2b5fb4'],
  xls: ['Excel ワークシート', 'X', '#1f7a45'], xlsx: ['Excel ワークシート', 'X', '#1f7a45'], ppt: ['PowerPoint プレゼンテーション', 'P', '#c4492a'], pptx: ['PowerPoint プレゼンテーション', 'P', '#c4492a'],
  png: ['PNG ファイル', '', '#2f8fd0'], jpg: ['JPG ファイル', '', '#2f8fd0'], jpeg: ['JPG ファイル', '', '#2f8fd0'], md: ['MD ファイル', 'MD', '#66707a'], txt: ['テキスト ドキュメント', 'TXT', '#66707a'],
};
export const extensionOf = (name: string): string => (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');
export const badgeOf = (name: string): readonly [string, string, string] => KINDS[extensionOf(name)] ?? ['ファイル', '', '#66707a'];
export const typeOf = (entry: Entry): string => (entry.kind === 'directory' ? 'ファイル フォルダー' : badgeOf(entry.name)[0]);
export const nameOf = (path: string): string => path.split('/').at(-1) ?? '';
export const parentOf = (path: string): string => path.split('/').slice(0, -1).join('/');
export const kilobytes = (bytes: number): string => `${Math.ceil(bytes / 1024).toLocaleString('ja-JP')} KB`;
export const sizeOf = (bytes: number): string => (bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(2)} MB`);
export const dateOf = (iso: string): string => new Date(iso).toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
