// 項目の一覧。詳細は Fluent UI の DataGrid、一覧と大アイコンは List で描く。
// 選択の決まり(Ctrl・Shift・矢印)はエクスプローラーに合わせて、ここで持つ
import { createTableColumn, DataGrid, DataGridBody, DataGridCell, DataGridHeader, DataGridHeaderCell, DataGridRow, Field, Input, List, ListItem } from '@fluentui/react-components';
import type { TableColumnSizingOptions } from '@fluentui/react-components';
import { ClockRegular, WarningRegular } from '@fluentui/react-icons';
import { useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent, MouseEvent, ReactNode } from 'react';
import type { FileEntry } from '@filetto/core';
import { startDrag } from './dragging';
import { EntryIcon, Thumbnail } from './icons';
import { MESSAGES, reasonText } from './messages';
import { dateOf, kilobytes, stemLength, typeOf } from './names';
import type { Sort, SortKey } from './names';

export type Layout = 'details' | 'list' | 'icons';
export interface Selection {
  readonly paths: ReadonlySet<string>;
  /** キーの操作の起点の行 */
  readonly focus: string | null;
  /** Shift で選ぶ範囲の、動かない側 */
  readonly anchor: string | null;
}
export const NO_SELECTION: Selection = { paths: new Set(), focus: null, anchor: null };
export const selectOnly = (...paths: readonly string[]): Selection => ({ paths: new Set(paths), focus: paths[0] ?? null, anchor: paths[0] ?? null });

const COLUMNS: readonly (readonly [SortKey, string])[] = [['name', '名前'], ['date', '更新日時'], ['type', '種類'], ['size', 'サイズ']];
// 並べ替えは sortEntries が済ませる。比べる関数は、見出しを押せる列だと Fluent UI へ伝えるためだけに渡す(引数の数を見ている)
const TABLE_COLUMNS = COLUMNS.map(([columnId, label]) => createTableColumn<FileEntry>({ columnId, compare: (_a, _b) => 0, renderHeaderCell: () => label }));
/** 列の幅(画素)と、窓が狭いときに縮めてよい下限。日時とサイズの下限は、字の幅の広い書体(Segoe UI の無い OS)でも切れない幅 */
const WIDTHS: Readonly<Record<SortKey, readonly [number, number]>> = { name: [264, 80], date: [140, 138], type: [160, 90], size: [80, 80] };
/** 利用者が変えた列の幅 */
export type Widths = Map<SortKey, number>;
const sizesOf = (widths: Widths): TableColumnSizingOptions =>
  Object.fromEntries(COLUMNS.map(([key]) => [key, { idealWidth: widths.get(key) ?? WIDTHS[key][0], defaultWidth: widths.get(key) ?? WIDTHS[key][0], minWidth: WIDTHS[key][1] }]));

/** 矢印は onKeyDown が選択と一緒に動かすので、List に付く矢印の移動を外す */
const OWN_KEYS = { 'data-tabster': undefined };

export interface ItemListProps {
  /** 並べ終えたもの */
  readonly entries: readonly FileEntry[];
  readonly layout: Layout;
  readonly sort: Sort;
  readonly onSort: (sort: Sort) => void;
  readonly selection: Selection;
  readonly onSelect: (selection: Selection) => void;
  readonly onOpen: (entry: FileEntry) => void;
  readonly onContextMenu: (event: MouseEvent, entry: FileEntry) => void;
  readonly renaming: string | null;
  /** 名前の編集の終わり。取り消しは null。変えられなければ、その理由を返す(編集を続ける) */
  readonly onRename: (entry: FileEntry, name: string | null) => Promise<string>;
  /** 列の幅の覚え書き。ほかの場所へ移っても同じものを渡す */
  readonly widths: Widths;
  readonly cut: ReadonlySet<string>;
  readonly dropOn: (folder: string) => object;
}

export function ItemList({ entries, layout, sort, onSort, selection, onSelect, onOpen, onContextMenu, renaming, onRename, widths, cut, dropOn }: ItemListProps): ReactNode {
  const [sizes] = useState(() => sizesOf(widths));
  // 列の幅を変えるまでは枠に収める。変えた後は、ほかの列を縮めずに、入りきらない分を横に動かして見せる
  const [isFitted, setFitted] = useState(widths.size === 0);
  const holder = useRef<HTMLDivElement>(null);
  /** Tab で入る行 */
  const entrance = entries.some((entry) => entry.path === selection.focus) ? selection.focus : (entries[0]?.path ?? null);

  const pick = (path: string, { ctrlKey, metaKey, shiftKey }: Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'shiftKey'>): void => {
    if (shiftKey) {
      const anchor = selection.anchor ?? entrance ?? path;
      const [from = 0, to = 0] = [anchor, path].map((target) => entries.findIndex((entry) => entry.path === target)).sort((a, b) => a - b);
      onSelect({ paths: new Set(entries.slice(Math.max(0, from), to + 1).map((entry) => entry.path)), focus: path, anchor });
    } else if (ctrlKey || metaKey) {
      const paths = new Set(selection.paths);
      if (!paths.delete(path)) paths.add(path);
      onSelect({ paths, focus: path, anchor: path });
    } else onSelect(selectOnly(path));
  };

  /** 大アイコンと一覧では、上下は見た目の隣へ動く */
  const neighbour = (at: number, key: string): number => {
    const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -1, ArrowRight: 1 }[key];
    if (step === undefined) return { Home: 0, End: entries.length - 1 }[key] ?? -1;
    if (layout === 'details') return key === 'ArrowUp' || key === 'ArrowDown' ? at + step : -1;
    const items = [...(holder.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [])];
    const here = items[at];
    const isRow = layout === 'icons';
    if (here === undefined || (key === 'ArrowLeft' || key === 'ArrowRight') === isRow) return at + step;
    // 並ぶ向きと直角の移動。同じ列(行)で、いちばん近いもの
    const same = isRow ? 'offsetLeft' : 'offsetTop';
    for (let next = at + step; next >= 0 && next < items.length; next += step) if (items[next]?.[same] === here[same]) return next;
    return -1;
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.altKey || !(event.target instanceof HTMLElement)) return;
    // 列の見出しからは、↓ で項目へ移る
    const path = event.key === 'ArrowDown' && event.target.closest('[role="columnheader"]') !== null ? entrance : event.target.dataset['path'];
    const at = entries.findIndex((entry) => entry.path === path);
    const entry = entries[at];
    if (entry === undefined) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      onOpen(entry);
      return;
    }
    if (event.key === ' ') {
      event.preventDefault();
      pick(entry.path, event);
      return;
    }
    if (!/^(Arrow|Home$|End$)/.test(event.key)) return;
    event.preventDefault();
    // 何も選んでいないときの最初の矢印は、いまの行を選ぶ
    const target = event.key.startsWith('Arrow') && (selection.paths.size === 0 || path !== event.target.dataset['path']) ? entry : entries[neighbour(at, event.key)];
    if (target === undefined) return;
    pick(target.path, { ctrlKey: false, metaKey: false, shiftKey: event.shiftKey });
    holder.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(target.path)}"]`)?.focus();
  };

  const itemProps = (entry: FileEntry): object => ({
    'data-path': entry.path,
    'aria-selected': selection.paths.has(entry.path),
    'data-cut': cut.has(entry.path) || undefined,
    tabIndex: entry.path === entrance ? 0 : -1,
    draggable: renaming === null,
    onClick: (event: MouseEvent) => pick(entry.path, event),
    onDoubleClick: () => onOpen(entry),
    onContextMenu: (event: MouseEvent) => onContextMenu(event, entry),
    onDragStart: (event: DragEvent) => {
      if (!selection.paths.has(entry.path)) onSelect(selectOnly(entry.path));
      startDrag(event, selection.paths.has(entry.path) ? entries.filter((item) => selection.paths.has(item.path)) : [entry]);
    },
    ...(entry.kind === 'directory' ? dropOn(entry.path) : {}),
  });
  const nameOf = (entry: FileEntry): ReactNode => (renaming === entry.path ? <NameEditor entry={entry} onDone={(name) => onRename(entry, name)} /> : <><span className="label" title={entry.name}>{entry.name}</span><ReadinessMark entry={entry} /></>);

  if (layout !== 'details') {
    const isIcons = layout === 'icons';
    return (
      <div ref={holder} onKeyDown={onKeyDown}>
        <List className={isIcons ? 'icons' : 'columns'} role="listbox" aria-label="項目" aria-multiselectable {...OWN_KEYS}>
          {entries.map((entry) => (
            <ListItem key={entry.path} role="option" className="item" {...itemProps(entry)}>
              {isIcons ? <Thumbnail entry={entry} size={64} /> : <EntryIcon entry={entry} />}
              {nameOf(entry)}
            </ListItem>
          ))}
        </List>
      </div>
    );
  }
  const cell = (entry: FileEntry, column: unknown): ReactNode => {
    if (column === 'name') return <span className="name-cell"><EntryIcon entry={entry} />{nameOf(entry)}</span>;
    if (column === 'date') return dateOf(entry.modifiedAt);
    if (column === 'type') return typeOf(entry);
    return entry.kind === 'file' ? <span className="number">{kilobytes(entry.size)}</span> : '';
  };
  return (
    <div ref={holder} onKeyDown={onKeyDown}>
      <DataGrid
        aria-label="項目"
        aria-multiselectable
        items={[...entries]}
        columns={TABLE_COLUMNS}
        getRowId={(entry: FileEntry) => entry.path}
        size="small"
        focusMode="none"
        sortable
        sortState={{ sortColumn: sort.by, sortDirection: sort.down ? 'descending' : 'ascending' }}
        onSortChange={(_event, { sortColumn, sortDirection }) => onSort({ by: sortColumn as SortKey, down: sortDirection === 'descending' })}
        resizableColumns
        resizableColumnsOptions={{ autoFitColumns: isFitted }}
        columnSizingOptions={sizes}
        onColumnResize={(_event, { columnId, width }) => {
          // 最初に変えたときは、ほかの列も、いま見えている幅のまま覚える
          if (widths.size === 0) holder.current?.querySelectorAll<HTMLElement>('[role="columnheader"]').forEach((head, at) => {
            const key = COLUMNS[at]?.[0];
            if (key !== undefined) widths.set(key, Number.parseFloat(head.style.width));
          });
          widths.set(columnId as SortKey, width);
          setFitted(false);
        }}
      >
        <DataGridHeader>
          <DataGridRow>{({ renderHeaderCell }) => <DataGridHeaderCell>{renderHeaderCell()}</DataGridHeaderCell>}</DataGridRow>
        </DataGridHeader>
        <DataGridBody<FileEntry>>
          {({ item, rowId }) => (
            <DataGridRow<FileEntry> key={rowId} className="item" {...itemProps(item)}>
              {({ columnId }) => <DataGridCell>{cell(item, columnId)}</DataGridCell>}
            </DataGridRow>
          )}
        </DataGridBody>
      </DataGrid>
    </div>
  );
}

/** まだ検索できないファイルにだけ付ける印 */
function ReadinessMark({ entry: { readiness, readinessReason } }: { entry: FileEntry }): ReactNode {
  if (readiness !== 'pending' && readiness !== 'failed') return null;
  const text = readiness === 'pending' ? MESSAGES.starting : MESSAGES.unreadable(reasonText(readinessReason));
  return <span className="mark" role="img" aria-label={text} title={text}>{readiness === 'pending' ? <ClockRegular /> : <WarningRegular />}</span>;
}

function NameEditor({ entry, onDone }: { entry: FileEntry; onDone: (name: string | null) => Promise<string> }): ReactNode {
  const [problem, setProblem] = useState('');
  /** Enter か Esc で終えた後の、フォーカスが外れた出来事を数えない */
  const isDone = useRef(false);
  const finish = (name: string | null): void => {
    if (isDone.current) return;
    isDone.current = true;
    void onDone(name).then((reason) => {
      if (reason === '') return;
      isDone.current = false;
      setProblem(reason);
    });
  };
  const stop = (event: MouseEvent): void => event.stopPropagation();
  return (
    <Field className="name-field" validationState={problem === '' ? 'none' : 'error'} validationMessage={problem === '' ? null : problem}>
    <Input
      className="name-editor"
      size="small"
      autoFocus
      aria-label="新しい名前"
      defaultValue={entry.name}
      onClick={stop}
      onDoubleClick={stop}
      onFocus={(event) => event.target.setSelectionRange(0, stemLength(entry))}
      onBlur={(event) => finish(event.target.value)}
      onKeyDown={(event) => {
        event.stopPropagation();
        // 日本語の変換を確定する Enter では終えない
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') finish(event.currentTarget.value);
        if (event.key === 'Escape') finish(null);
      }}
    />
    </Field>
  );
}
