import { Tree, TreeItem, TreeItemLayout } from '@fluentui/react-components';
import type { TreeItemValue } from '@fluentui/react-components';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { Folder } from './client';
import { FolderIcon } from './icons';
import { parentOf, ROOT_NAME } from './names';

/** ルートのパスは空文字なので、木の値には使えない */
const valueOf = (path: string): string => `/${path}`;

export function FolderTree({ root, current, onOpen, dropOn }: { root: Folder; current: string | null; onOpen: (path: string) => void; dropOn: (folder: string) => object }): ReactNode {
  const [open, setOpen] = useState<ReadonlySet<TreeItemValue>>(new Set([valueOf('')]));
  // 表示中のフォルダーが見えるように、その上を開く
  useEffect(() => {
    if (current === null || current === '') return;
    const above = new Set<TreeItemValue>();
    for (let path = parentOf(current); ; path = parentOf(path)) {
      above.add(valueOf(path));
      if (path === '') break;
    }
    setOpen((now) => ([...above].every((value) => now.has(value)) ? now : new Set([...now, ...above])));
  }, [current]);

  const branch = (folder: Folder): ReactNode => (
    <TreeItem key={folder.path} value={valueOf(folder.path)} itemType={folder.folders.length > 0 ? 'branch' : 'leaf'} data-folder={folder.path} aria-selected={folder.path === current} onClick={(event) => { event.stopPropagation(); if ((event.target as Element).closest('.fui-TreeItemLayout__expandIcon') === null) onOpen(folder.path); }}>
      <TreeItemLayout iconBefore={<FolderIcon />} title={folder.name || ROOT_NAME} {...dropOn(folder.path)}>
        {folder.name || ROOT_NAME}
      </TreeItemLayout>
      {folder.folders.length > 0 && <Tree>{folder.folders.map(branch)}</Tree>}
    </TreeItem>
  );
  return (
    <Tree
      aria-label="フォルダー"
      size="small"
      openItems={open}
      onOpenChange={(_event, data) => {
        // 名前のクリックは移動だけ。開閉は、矢印のアイコンと ← → で行う
        if (data.type !== 'Click') setOpen(data.openItems);
      }}
    >
      {branch(root)}
    </Tree>
  );
}
