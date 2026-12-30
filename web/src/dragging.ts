// ドラッグで運ぶもの。画面の中の項目と、PC のファイル
import { useState } from 'react';
import type { DragEvent } from 'react';
import type { FileEntry } from '@filetto/core';

type Dragged = Pick<FileEntry, 'path' | 'kind'>;
/** 画面の中でドラッグしている項目。独自の型を dataTransfer に入れても、WebKit では落とす前に見分けられないので、ここに持つ */
let dragged: readonly Dragged[] = [];

export function startDrag(event: DragEvent, entries: readonly FileEntry[]): void {
  dragged = entries;
  // 何か入れないと、始まらないブラウザがある
  event.dataTransfer.setData('text/plain', entries.map(({ path }) => path).join('\n'));
  event.dataTransfer.effectAllowed = 'move';
  window.addEventListener('dragend', () => { dragged = []; }, { once: true });
}

export interface DropHandlers {
  readonly onMove: (sources: readonly Dragged[], folder: string) => void;
  readonly onUpload: (data: DataTransfer, folder: string) => void;
}

/** 落とせる場所の属性。over は、いま上に在るフォルダー */
export function useDrop({ onMove, onUpload }: DropHandlers): (folder: string) => object {
  const [over, setOver] = useState<string | null>(null);
  return (folder) => ({
    'data-over': over === folder || undefined,
    onDragOver: (event: DragEvent) => {
      if (dragged.length === 0 && !event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = dragged.length > 0 ? 'move' : 'copy';
      setOver(folder);
    },
    onDragLeave: () => setOver(null),
    onDrop: (event: DragEvent) => {
      event.preventDefault();
      event.stopPropagation();
      setOver(null);
      if (dragged.length > 0) onMove(dragged, folder);
      else onUpload(event.dataTransfer, folder);
    },
  });
}
