// 行の描画。コアは「行へ当てる属性の組」だけを返し、行の中身と要素は利用者が決める。
import type { ReactNode } from 'react';

export interface RowEntry {
  readonly name: string;
  readonly kind: 'file' | 'directory';
  readonly size?: number | null | undefined;
}

/** 既定の行: 名前だけ */
export function PlainRow({ entry }: { entry: RowEntry }): ReactNode {
  return <span data-testid="name">{entry.name}</span>;
}

/** 差し替えた行: 種類の印と大きさを添えたカード */
export function CardRow({ entry, tailwind }: { entry: RowEntry; tailwind: boolean }): ReactNode {
  return (
    <span data-testid="card" className={tailwind ? 'card inline-flex items-center gap-2' : 'card'}>
      <span data-testid="card-icon" className="card-icon">
        {entry.kind === 'directory' ? 'DIR' : 'FILE'}
      </span>
      <span data-testid="name">{entry.name}</span>
      <span data-testid="card-size" className="card-size">
        {entry.kind === 'file' && typeof entry.size === 'number' ? `${entry.size} B` : ''}
      </span>
    </span>
  );
}
