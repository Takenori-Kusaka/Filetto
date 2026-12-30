// 名前・種類・大きさ・日時の見せ方
import type { FileEntry } from '@filetto/core';

/** ルートの呼び名 */
export const ROOT_NAME = '書類';

/** 拡張子 → 種類の名前・絵の文字・絵の色 */
const KINDS: Readonly<Record<string, readonly [string, string, string]>> = {
  pdf: ['PDF ファイル', 'PDF', '#c8372d'],
  doc: ['Word 文書', 'W', '#2b5fb4'],
  docx: ['Word 文書', 'W', '#2b5fb4'],
  xls: ['Excel ワークシート', 'X', '#1f7a45'],
  xlsx: ['Excel ワークシート', 'X', '#1f7a45'],
  ppt: ['PowerPoint プレゼンテーション', 'P', '#c4492a'],
  pptx: ['PowerPoint プレゼンテーション', 'P', '#c4492a'],
  png: ['PNG ファイル', '', '#2f8fd0'],
  jpg: ['JPG ファイル', '', '#2f8fd0'],
  jpeg: ['JPG ファイル', '', '#2f8fd0'],
  gif: ['GIF ファイル', '', '#2f8fd0'],
  webp: ['WEBP ファイル', '', '#2f8fd0'],
  bmp: ['BMP ファイル', '', '#2f8fd0'],
  md: ['MD ファイル', 'MD', '#66707a'],
  txt: ['テキスト ドキュメント', 'TXT', '#66707a'],
};
const OFFICE = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx']);

/** 拡張子の始まる位置。'.gitignore' のように先頭の点だけなら、拡張子は無い */
const extensionAt = (name: string): number => (name.lastIndexOf('.') > 0 ? name.lastIndexOf('.') : name.length);
export const extensionOf = (name: string): string => name.slice(extensionAt(name) + 1).toLowerCase();
export const stemLength = (entry: Pick<FileEntry, 'name' | 'kind'>): number => (entry.kind === 'directory' ? entry.name.length : extensionAt(entry.name));
export const badgeOf = (name: string): readonly [string, string, string] => KINDS[extensionOf(name)] ?? [extensionOf(name) === '' ? 'ファイル' : `${extensionOf(name).toUpperCase()} ファイル`, '?', '#66707a'];
export const typeOf = (entry: Pick<FileEntry, 'name' | 'kind'>): string => (entry.kind === 'directory' ? 'ファイル フォルダー' : badgeOf(entry.name)[0]);
/** 絵として見せる方法 */
export const pictureOf = (name: string): 'pdf' | 'office' | 'image' | null => {
  const extension = extensionOf(name);
  if (extension === 'pdf') return 'pdf';
  if (OFFICE.has(extension)) return 'office';
  return KINDS[extension]?.[1] === '' ? 'image' : null;
};

export const nameOf = (path: string): string => path.split('/').at(-1) ?? '';
export const parentOf = (path: string): string => path.split('/').slice(0, -1).join('/');
export const join = (folder: string, name: string): string => (folder === '' ? name : `${folder}/${name}`);
export const placeName = (folder: string): string => (folder === '' ? ROOT_NAME : nameOf(folder));

const withSuffix = (name: string, suffix: string, kind: FileEntry['kind']): string => {
  const at = stemLength({ name, kind });
  return `${name.slice(0, at)}${suffix}${name.slice(at)}`;
};
/** まだ使われていない「名前 (2)」 */
export function freeName(name: string, kind: FileEntry['kind'], isTaken: (name: string) => boolean): string {
  for (let number = 2; ; number += 1) {
    const candidate = withSuffix(name, ` (${number})`, kind);
    if (!isTaken(candidate)) return candidate;
  }
}
/** 同じフォルダーへコピーするときの名前 */
export function copyName(name: string, kind: FileEntry['kind'], isTaken: (name: string) => boolean): string {
  const first = withSuffix(name, ' - コピー', kind);
  return isTaken(first) ? freeName(first, kind, isTaken) : first;
}

export const kilobytes = (bytes: number): string => `${Math.ceil(bytes / 1024).toLocaleString('ja-JP')} KB`;
export const sizeOf = (bytes: number): string =>
  bytes < 1024 ? `${bytes} バイト` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(2)} MB`;
const DATE = new Intl.DateTimeFormat('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
export const dateOf = (iso: string): string => DATE.format(new Date(iso));

export type SortKey = 'name' | 'date' | 'type' | 'size';
export interface Sort {
  readonly by: SortKey;
  readonly down: boolean;
}
const collator = new Intl.Collator('ja', { numeric: true });
/** フォルダーを先にして並べる(降順では後) */
export function sortEntries(entries: readonly FileEntry[], { by, down }: Sort): FileEntry[] {
  const compare = (a: FileEntry, b: FileEntry): number => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    const order =
      by === 'size' ? a.size - b.size : by === 'date' ? Date.parse(a.modifiedAt) - Date.parse(b.modifiedAt) : by === 'type' ? collator.compare(typeOf(a), typeOf(b)) : 0;
    return order || collator.compare(a.name, b.name);
  };
  return [...entries].sort((a, b) => (down ? -compare(a, b) : compare(a, b)));
}
