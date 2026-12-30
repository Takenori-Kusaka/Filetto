// ごみ箱。残りの日数だけを出し、完全削除の予告は出さない(F-004 基準 23)
import { Button } from '@fluentui/react-components';
import { ArrowUndoRegular } from '@fluentui/react-icons';
import type { ReactNode } from 'react';
import type { TrashItem } from '@filetto/core';
import { useFilettoStore } from '@filetto/react';
import { trash } from './client';
import { EntryIcon } from './icons';
import { MESSAGES } from './messages';
import { dateOf, kilobytes, nameOf, parentOf, placeName } from './names';

export function TrashView({ onRestore }: { onRestore: (item: TrashItem) => void }): ReactNode {
  const { items, loading } = useFilettoStore(trash);
  if (items.length === 0) return loading ? null : <p className="empty">ごみ箱は空です</p>;
  return (
    <>
      <div className="trash-row trash-heads" aria-hidden="true"><span>名前</span><span>元の場所</span><span>削除した日時</span><span>サイズ</span><span>完全に消えるまで</span><span /></div>
      <ul className="trash-items" role="list" aria-label="ごみ箱の項目">
        {items.map((item) => {
          const { onClick: _core, ...props } = trash.getRestoreProps(item);
          const kind = item.kind ?? 'file';
          return (
            <li key={item.id} className="trash-row" data-path={item.originalPath}>
              <span className="name-cell"><EntryIcon entry={{ name: nameOf(item.originalPath), kind }} /><span>{nameOf(item.originalPath)}</span></span>
              <span>{parentOf(item.originalPath) === '' ? placeName('') : parentOf(item.originalPath)}</span>
              <span>{dateOf(item.deletedAt)}</span>
              <span>{kilobytes(item.size)}</span>
              <span>{item.remainingDays === null ? MESSAGES.unlimited : MESSAGES.remaining(item.remainingDays)}</span>
              <Button {...props} size="small" icon={<ArrowUndoRegular />} aria-label={MESSAGES.restore(item.originalPath)} onClick={() => onRestore(item)}>元に戻す</Button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
