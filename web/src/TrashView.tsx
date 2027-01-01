// ごみ箱。残りの日数だけを出し、完全削除の予告は出さない(F-004 基準 23)
import { Button, Checkbox } from '@fluentui/react-components';
import { ArrowUndoRegular } from '@fluentui/react-icons';
import { useMemo, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { TrashItem } from '@filetto/core';
import { useFilettoStore } from '@filetto/react';
import { trash } from './client';
import { ContextMenu } from './commands';
import { EntryIcon } from './icons';
import { MESSAGES } from './messages';
import { dateOf, kilobytes, nameOf } from './names';

export function TrashView({ onRestore }: { onRestore: (items: readonly TrashItem[]) => void }): ReactNode {
  const { items: stored, loading } = useFilettoStore(trash);
  const items = useMemo(() => [...stored].sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt)), [stored]);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [menu, setMenu] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const chosen = items.filter((item) => picked.has(item.id));
  const pickAll = (): void => setPicked(new Set(items.map((item) => item.id)));
  const toggle = (id: string): void => {
    const next = new Set(picked);
    if (!next.delete(id)) next.add(id);
    setPicked(next);
  };
  const restoreChosen = chosen.length === 0 ? undefined : () => { setPicked(new Set()); onRestore(chosen); };
  const openMenu = (event: MouseEvent, item: TrashItem): void => {
    event.preventDefault();
    if (!picked.has(item.id)) setPicked(new Set([item.id]));
    setMenu({ x: event.clientX, y: event.clientY });
  };
  if (items.length === 0) return loading ? null : <p className="empty">ごみ箱は空です</p>;
  return (
    <>
      <div className="trash-tools">
        <Checkbox label="すべて選択" checked={chosen.length === 0 ? false : chosen.length === items.length ? true : 'mixed'} onChange={() => (chosen.length === items.length ? setPicked(new Set()) : pickAll())} />
        <Button size="small" icon={<ArrowUndoRegular />} disabled={restoreChosen === undefined} onClick={restoreChosen}>選んだ項目を復元</Button>
        {chosen.length > 0 && <span className="quiet">{chosen.length} 個の項目を選択</span>}
      </div>
      <div className="trash-row trash-heads" aria-hidden="true"><span /><span>名前</span><span>元の場所</span><span>削除した日時</span><span>サイズ</span><span>残りの日数</span><span>復元</span></div>
      <ul className="trash-items" role="list" aria-label="ごみ箱の項目">
        {items.map((item) => {
          const { onClick: _core, ...props } = trash.getRestoreProps(item);
          const kind = item.kind ?? 'file';
          return (
            <li key={item.id} className="trash-row" data-path={item.originalPath} data-picked={picked.has(item.id) || undefined} onContextMenu={(event) => openMenu(event, item)} onClick={(event) => { if ((event.target as Element).closest('button, input, label') === null) toggle(item.id); }}>
              <Checkbox aria-label={`${item.originalPath} を選択`} checked={picked.has(item.id)} onChange={() => toggle(item.id)} />
              <span className="name-cell"><EntryIcon entry={{ name: nameOf(item.originalPath), kind }} /><span>{nameOf(item.originalPath)}</span></span>
              <span title={item.originalPath}>{item.originalPath}</span>
              <span>{dateOf(item.deletedAt)}</span>
              <span>{kilobytes(item.size)}</span>
              <span>{item.remainingDays === null ? MESSAGES.unlimited : MESSAGES.remaining(item.remainingDays)}</span>
              <Button {...props} size="small" icon={<ArrowUndoRegular />} aria-label={MESSAGES.restore(item.originalPath)} title={MESSAGES.restore(item.originalPath)} onClick={() => onRestore([item])} />
            </li>
          );
        })}
      </ul>
      {menu !== null && <ContextMenu at={menu} commands={[{ label: '復元', icon: <ArrowUndoRegular />, run: restoreChosen }, '-', { label: 'すべて選択', run: pickAll }]} onClose={() => setMenu(null)} />}
    </>
  );
}
