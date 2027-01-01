// フォルダーとファイルの絵。コマンドのアイコンは Fluent UI System Icons(MIT)を使い、この 2 つだけ自分で描いている
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { FileEntry } from '@filetto/core';
import { thumbnailUrl } from './client';
import { badgeOf, pictureOf } from './names';

export function FolderIcon({ size = 16 }: { size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
      <path d="M4 11a4 4 0 0 1 4-4h10l5 5h17a4 4 0 0 1 4 4v6H4z" fill="#e0a11b" />
      <path d="M4 19a3 3 0 0 1 3-3h34a3 3 0 0 1 3 3v18a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" fill="#ffd35c" />
      <path d="M4 36h40v1a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" fill="#f2b632" />
    </svg>
  );
}

export function FileIcon({ name, size = 16 }: { name: string; size?: number }): ReactNode {
  const [, mark, color] = badgeOf(name);
  const wide = mark.length > 1;
  // 記号は CSS が描く。SVG の文字にすると、名前の文字の一部として読まれ、写される
  return (
    <span className="file-icon" aria-hidden="true" data-mark={mark === '?' ? undefined : mark || undefined} style={{ fontSize: size }}>
      <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
        <path d="M9 6a3 3 0 0 1 3-3h17l11 11v28a3 3 0 0 1-3 3H12a3 3 0 0 1-3-3z" fill="#fff" stroke="#a9b0b7" strokeWidth="1.5" />
        <path d="M29 3v8a3 3 0 0 0 3 3h8z" fill="#dfe3e7" stroke="#a9b0b7" strokeWidth="1.5" />
        {mark === '' && (
          <>
            <rect x="13" y="20" width="23" height="18" rx="2" fill={color} />
            <path d="m13 36 8-9 6 6 4-4 5 5v2a2 2 0 0 1-2 2H15a2 2 0 0 1-2-2z" fill="#d6eefb" />
            <circle cx="30" cy="25" r="2" fill="#fff3b0" />
          </>
        )}
        {mark === '?' && <path d="M16 22h16M16 28h16M16 34h10" stroke="#a9b0b7" strokeWidth="2" />}
        {mark !== '' && mark !== '?' && <rect x="4" y="21" width={wide ? 31 : 21} height="18" rx="2.5" fill={color} />}
      </svg>
    </span>
  );
}

export const EntryIcon = ({ entry, size = 16 }: { entry: Pick<FileEntry, 'name' | 'kind'>; size?: number }): ReactNode =>
  entry.kind === 'directory' ? <FolderIcon size={size} /> : <FileIcon name={entry.name} size={size} />;

/** 中身の縮小表示。作れないファイルは絵のアイコン */
export function Thumbnail({ entry, size }: { entry: FileEntry; size: number }): ReactNode {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  if (state === 'failed' || entry.id === undefined || entry.kind !== 'file' || pictureOf(entry.name) === null) return <EntryIcon entry={entry} size={size} />;
  // 隠すと loading="lazy" が読み込みを始めないので、できるまでは透明にして重ねる
  return (
    <span className="thumbnail" data-state={state}>
      {state === 'loading' && <EntryIcon entry={entry} size={size} />}
      <img src={thumbnailUrl(entry.id)} alt="" loading="lazy" draggable={false} onLoad={() => setState('ready')} onError={() => setState('failed')} />
    </span>
  );
}
