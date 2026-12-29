// コマンドのアイコンは Fluent UI System Icons(MIT)。フォルダーとファイルの絵は、この見本で描いたもの
import type { ReactNode } from 'react';
import { badgeOf } from './filetto';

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
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
      <path d="M9 6a3 3 0 0 1 3-3h17l11 11v28a3 3 0 0 1-3 3H12a3 3 0 0 1-3-3z" fill="#fff" stroke="#a9b0b7" strokeWidth="1.5" />
      <path d="M29 3v8a3 3 0 0 0 3 3h8z" fill="#dfe3e7" stroke="#a9b0b7" strokeWidth="1.5" />
      {mark === '' ? (
        <><rect x="13" y="20" width="23" height="18" rx="2" fill={color} /><path d="m13 36 8-9 6 6 4-4 5 5v2a2 2 0 0 1-2 2H15a2 2 0 0 1-2-2z" fill="#d6eefb" /><circle cx="30" cy="25" r="2" fill="#fff3b0" /></>
      ) : (
        <><rect x="4" y="21" width={mark.length > 1 ? 31 : 21} height="18" rx="2.5" fill={color} /><text x={mark.length > 1 ? 19.5 : 14.5} y="35" fontSize={mark.length > 1 ? 13 : 15} fontWeight="700" fill="#fff" textAnchor="middle" fontFamily="Segoe UI, sans-serif">{mark}</text></>
      )}
    </svg>
  );
}
