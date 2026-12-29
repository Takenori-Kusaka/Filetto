// Windows 11 のエクスプローラーに準拠した画面を、Filetto の部品(@filetto/core と @filetto/react)で組んだ見本。
// 部品は状態・操作・属性の組だけを渡す。並べ方・見た目・メニューは、すべてこのアプリの側に在る。
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, FormEvent, KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from 'react';
import {
  AddCircleRegular, ArrowClockwiseRegular, ArrowLeftRegular, ArrowRightRegular, ArrowSortRegular, ArrowUndoRegular, ArrowUpRegular, CheckmarkRegular, ChevronDownRegular, ChevronRightRegular, ClipboardPasteRegular,
  CopyRegular, CutRegular, DeleteRegular, DismissRegular, DocumentTextRegular, FilterRegular, GridRegular, InfoRegular, ArrowDownloadRegular, MoreHorizontalRegular, PanelRightRegular, RenameRegular, SearchRegular, ShareRegular, TextBulletListRegular, AppsListRegular,
} from '@fluentui/react-icons';
import type { SearchHit } from '@filetto/core';
import { useFilettoStore } from '@filetto/react';
import { BASE, badgeOf, browser, dateOf, extensionOf, kilobytes, loadFolders, move, nameOf, parentOf, search, sizeOf, trash, typeOf, versionsOf } from './filetto';
import type { Entry, Folder, Version } from './filetto';
import { FileIcon, FolderIcon } from './icons';
import { FilePreview, PassagePreview } from './Preview';

type Place = { readonly at: 'folder'; readonly path: string } | { readonly at: 'search'; readonly words: string } | { readonly at: 'trash' };
type SortKey = 'name' | 'date' | 'type' | 'size';
type Layout = 'details' | 'list' | 'icons';
type Pane = 'preview' | 'details' | null;
interface Item { readonly label: string; readonly icon?: ReactNode; readonly keys?: string; readonly run?: (() => void) | undefined; readonly checked?: boolean; readonly why?: string }
type Menu = readonly (Item | '-')[];

const COLUMNS: readonly (readonly [SortKey, string])[] = [['name', '名前'], ['date', '更新日時'], ['type', '種類'], ['size', 'サイズ']];
const LAYOUTS: readonly (readonly [Layout, string, ReactNode])[] = [['icons', '大アイコン', <GridRegular key="i" />], ['list', '一覧', <AppsListRegular key="l" />], ['details', '詳細', <TextBulletListRegular key="d" />]];
const NOT_YET = 'Filetto にまだ無い機能です';
const collator = new Intl.Collator('ja', { numeric: true });

function MenuList({ items, close }: { items: Menu; close: () => void }): ReactNode {
  return (
    <div className="menu" role="menu">
      {items.map((item, index) => item === '-' ? <hr key={index} /> : (
        <button key={item.label} type="button" role={item.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={item.checked} disabled={item.run === undefined} title={item.run === undefined ? item.why : undefined} onClick={() => { close(); item.run?.(); }}>
          <span className="menu-icon">{item.checked === true ? <CheckmarkRegular /> : item.icon}</span><span>{item.label}</span><kbd>{item.keys}</kbd>
        </button>
      ))}
    </div>
  );
}

export function Explorer(): ReactNode {
  const files = useFilettoStore(browser);
  const found = useFilettoStore(search);
  const bin = useFilettoStore(trash);
  const [trail, setTrail] = useState<{ readonly places: readonly Place[]; readonly at: number }>({ places: [{ at: 'folder', path: '' }], at: 0 });
  const [folders, setFolders] = useState<readonly Folder[]>([]);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set(['']));
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [sort, setSort] = useState<{ readonly by: SortKey; readonly down: boolean }>({ by: 'name', down: false });
  const [layout, setLayout] = useState<Layout>('details');
  const [filter, setFilter] = useState('');
  const [pane, setPane] = useState<Pane>('preview');
  const [clip, setClip] = useState<readonly string[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ readonly name: string; readonly x: number; readonly y: number } | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [words, setWords] = useState('');
  const [notice, setNotice] = useState('');
  const [undo, setUndo] = useState<{ readonly run: () => Promise<void> } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [widths, setWidths] = useState([300, 130, 160, 84]);
  const searchBox = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const anchor = useRef<string | null>(null);
  /** 最後に開こうとしたフォルダー。取り直しが、進行中の移動を打ち消さないようにする */
  const wanted = useRef('');
  const place = trail.places[trail.at] ?? { at: 'folder', path: '' };

  // ---- 移動と履歴
  const show = useCallback((target: Place): void => {
    setPicked(new Set()); setRenaming(null); setAddress(null); setFilter('');
    anchor.current = null;
    if (target.at === 'folder') {
      setWords('');
      setOpen((now) => new Set([...now, '', ...target.path.split('/').map((_, index, parts) => parts.slice(0, index).join('/'))]));
      wanted.current = target.path;
      void browser.navigate(target.path);
    } else if (target.at === 'trash') { setWords(''); void trash.load(); }
    else {
      setWords(target.words);
      void search.search(target.words).then(() => {
        const first = search.getState().hits.find((hit) => hit.location.status === 'known');
        if (first !== undefined) void search.select({ hit: first });
      });
    }
  }, []);
  const go = (target: Place): void => {
    setNotice('');
    if (JSON.stringify(target) !== JSON.stringify(place)) setTrail({ places: [...trail.places.slice(0, trail.at + 1), target], at: trail.at + 1 });
    show(target);
  };
  const travel = (step: number): void => {
    const target = trail.places[trail.at + step];
    if (target === undefined) return;
    setTrail({ ...trail, at: trail.at + step });
    show(target);
  };
  const goUp = (): void => { if (place.at === 'folder' && place.path !== '') go({ at: 'folder', path: parentOf(place.path) }); };
  const reload = useCallback(async (): Promise<void> => { await Promise.all([browser.navigate(wanted.current), trash.load(), loadFolders().then(setFolders)]); }, []);
  const refresh = (): void => { if (place.at === 'search') show(place); else void reload(); };
  useEffect(() => { show({ at: 'folder', path: '' }); void trash.load(); void loadFolders().then(setFolders); }, [show]);

  // ---- 並べ替えと絞り込み
  const entries = useMemo(() => {
    const value = (entry: Entry): string | number => sort.by === 'date' ? entry.modifiedAt : sort.by === 'size' ? entry.size : sort.by === 'type' ? typeOf(entry) : entry.name;
    const compare = (a: Entry, b: Entry): number => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
      const [x, y] = [value(a), value(b)];
      const order = (typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(String(x), String(y))) || collator.compare(a.name, b.name);
      return sort.down ? -order : order;
    };
    return (files.entries as readonly Entry[]).filter((entry) => filter === '' || typeOf(entry) === filter).sort(compare);
  }, [files.entries, sort, filter]);
  const types = [...new Set((files.entries as readonly Entry[]).map(typeOf))].sort(collator.compare);
  const inFolder = place.at === 'folder';
  const chosen = inFolder ? entries.filter((entry) => picked.has(entry.path)) : [];
  const chosenFiles = chosen.filter((entry) => entry.kind === 'file');
  const onlyFiles = chosen.length > 0 && chosenFiles.length === chosen.length;
  const one = chosen.length === 1 ? chosen[0] : undefined;
  const oneFile = one?.kind === 'file' ? one : undefined;
  const binItem = place.at === 'trash' ? bin.items.find((item) => picked.has(item.id)) : undefined;

  const pick = (path: string, event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): void => {
    const order = entries.map((entry) => entry.path);
    if (event.shiftKey && anchor.current !== null) {
      const [from, to] = [order.indexOf(anchor.current), order.indexOf(path)].sort((a, b) => a - b);
      setPicked(new Set(order.slice(from, (to ?? 0) + 1)));
    } else if (event.ctrlKey || event.metaKey) {
      setPicked((now) => { const next = new Set(now); if (!next.delete(path)) next.add(path); return next; });
      anchor.current = path;
    } else { setPicked(new Set([path])); anchor.current = path; }
    browser.select(path);
  };
  const openEntry = (entry: Entry): void => { if (entry.kind === 'directory') go({ at: 'folder', path: entry.path }); else setPane('preview'); };

  // ---- 操作(どれも、元に戻せる)
  const relocate = async (paths: readonly string[], folder: string): Promise<void> => {
    const moved: (readonly [string, string])[] = [];
    let problem: string | null = null;
    for (const path of paths) {
      const target = folder === '' ? nameOf(path) : `${folder}/${nameOf(path)}`;
      if (target === path) continue;
      const failed = await move(path, target);
      if (failed === null) moved.push([path, target]); else problem = `${nameOf(path)}: ${failed}`;
    }
    setClip([]);
    if (moved.length > 0) setUndo({ run: async () => { for (const [from, to] of moved) await move(to, from); } });
    setNotice(problem ?? (moved.length > 0 ? `${moved.length} 個の項目を「${folder === '' ? '書類' : nameOf(folder)}」へ移動しました` : ''));
    await reload();
  };
  const discard = async (): Promise<void> => {
    const paths = chosenFiles.map((entry) => entry.path);
    for (const path of paths) await browser.remove(path);
    const failed = browser.getState().error !== null;
    await reload();
    const ids = trash.getState().items.filter((item) => paths.includes(item.originalPath)).map((item) => item.id);
    setPicked(new Set());
    setUndo({ run: async () => { for (const id of ids) await trash.restore(id); } });
    setNotice(failed ? 'ごみ箱へ移動できなかった項目があります' : `${paths.length} 個の項目をごみ箱へ移動しました`);
  };
  const restore = async (id: string): Promise<void> => {
    await trash.restore(id);
    setNotice(trash.getState().error === null ? '元の場所へ戻しました' : '同じ名前のファイルがあるため、戻せませんでした');
    setPicked(new Set());
    setUndo(null);
    await reload();
  };
  const rename = async (entry: Entry, name: string): Promise<void> => {
    setRenaming(null);
    list.current?.focus();
    if (name.trim() === '' || name === entry.name) return;
    const target = [...entry.path.split('/').slice(0, -1), name.trim()].join('/');
    const problem = await move(entry.path, target);
    if (problem === null) setUndo({ run: async () => { await move(target, entry.path); } });
    setNotice(problem ?? '');
    await reload();
    if (problem === null) { setPicked(new Set([target])); browser.select(target); }
  };
  const undoLast = (): void => { if (undo !== null) { setUndo(null); setNotice('元に戻しました'); void undo.run().then(reload); } };
  const save = (id: string | undefined): void => { if (id !== undefined) window.location.assign(`${BASE}/api/documents/${id}/content`); };

  const act = {
    cut: onlyFiles ? () => setClip(chosenFiles.map((entry) => entry.path)) : undefined,
    paste: clip.length > 0 && inFolder ? () => void relocate(clip, files.path) : undefined,
    rename: oneFile !== undefined ? () => setRenaming(oneFile.path) : undefined,
    remove: onlyFiles ? () => void discard() : undefined,
    save: oneFile !== undefined ? () => save(oneFile.id) : undefined,
    undo: undo !== null ? undoLast : undefined,
    all: inFolder && entries.length > 0 ? () => setPicked(new Set(entries.map((entry) => entry.path))) : undefined,
  };
  const folderOnly = chosen.some((entry) => entry.kind === 'directory') ? 'フォルダーの操作は、Filetto にまだ無い機能です' : 'ファイルを選んでください';

  const onKey = (event: globalThis.KeyboardEvent): void => {
    const typing = event.target instanceof HTMLInputElement;
    const control = event.ctrlKey || event.metaKey;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const run = (action: (() => void) | undefined): void => { event.preventDefault(); action?.(); };
    if (key === 'Escape') { setMenu(null); setClip([]); return; }
    if (event.altKey) {
      if (key === 'ArrowUp') run(goUp); else if (key === 'ArrowLeft') run(() => travel(-1)); else if (key === 'ArrowRight') run(() => travel(1));
      else if (key === 'd') run(() => setAddress(inFolder ? files.path : ''));
      else if (key === 'p') run(() => setPane(event.shiftKey ? (pane === 'details' ? null : 'details') : pane === 'preview' ? null : 'preview'));
      return;
    }
    if (key === 'F5') { run(refresh); return; }
    if (key === 'F3' || (control && (key === 'e' || key === 'f'))) { run(() => searchBox.current?.select()); return; }
    if (typing) return;
    if (control) {
      if (key === 'x') run(act.cut); else if (key === 'v') run(act.paste); else if (key === 'z') run(act.undo); else if (key === 'a') run(act.all); else if (key === 'd') run(act.remove);
      return;
    }
    if (key === 'F2') run(act.rename); else if (key === 'Delete') run(act.remove); else if (key === 'Backspace') run(() => travel(-1));
  };
  // 押したボタンが消えてフォーカスが外れても効くように、ページ全体で受ける
  const latestKey = useRef(onKey);
  latestKey.current = onKey;
  useEffect(() => {
    const listen = (event: globalThis.KeyboardEvent): void => latestKey.current(event);
    window.addEventListener('keydown', listen);
    return () => window.removeEventListener('keydown', listen);
  }, []);
  const onListKey = (event: KeyboardEvent): void => {
    if (event.altKey || event.ctrlKey || event.target instanceof HTMLInputElement) return;
    const now = entries.findIndex((entry) => entry.path === files.selectedPath);
    const step = { ArrowDown: now + 1, ArrowUp: Math.max(0, now - 1), Home: 0, End: entries.length - 1 }[event.key];
    if (event.key === 'Enter' && entries[now] !== undefined) { event.preventDefault(); openEntry(entries[now]); }
    if (step === undefined) return;
    event.preventDefault();
    const target = entries[Math.min(step, entries.length - 1)];
    if (target === undefined) return;
    pick(target.path, event);
    document.getElementById(browser.getRowProps(target).id)?.scrollIntoView({ block: 'nearest' });
  };

  // ---- ドラッグで移動
  const dropOn = (folder: string) => ({
    onDragOver: (event: DragEvent) => { event.preventDefault(); setOver(folder); },
    onDragLeave: () => setOver(null),
    onDrop: (event: DragEvent) => { event.preventDefault(); setOver(null); const paths = JSON.parse(event.dataTransfer.getData('application/x-filetto') || '[]') as string[]; if (paths.length > 0) void relocate(paths, folder); },
    'data-over': over === folder || undefined,
  });

  // ---- メニュー
  const menus: Readonly<Record<string, () => Menu>> = {
    sort: () => [...COLUMNS.map(([key, label]) => ({ label, checked: sort.by === key, run: () => setSort({ ...sort, by: key }) })), '-' as const, { label: '昇順', checked: !sort.down, run: () => setSort({ ...sort, down: false }) }, { label: '降順', checked: sort.down, run: () => setSort({ ...sort, down: true }) }],
    view: () => [...LAYOUTS.map(([key, label, icon]) => ({ label, icon, checked: layout === key, run: () => setLayout(key) })), '-' as const, { label: '詳細ウィンドウ', keys: 'Alt+Shift+P', checked: pane === 'details', run: () => setPane(pane === 'details' ? null : 'details') }, { label: 'プレビュー ウィンドウ', keys: 'Alt+P', checked: pane === 'preview', run: () => setPane(pane === 'preview' ? null : 'preview') }],
    filter: () => [{ label: 'すべて', checked: filter === '', run: () => setFilter('') }, '-', ...types.map((type) => ({ label: type, checked: filter === type, run: () => setFilter(type) }))],
    more: () => [{ label: '元に戻す', icon: <ArrowUndoRegular />, keys: 'Ctrl+Z', run: act.undo }, '-', { label: 'すべて選択', keys: 'Ctrl+A', run: act.all }, { label: '選択解除', run: picked.size > 0 ? () => setPicked(new Set()) : undefined }, { label: '選択の切り替え', run: inFolder ? () => setPicked(new Set(entries.filter((entry) => !picked.has(entry.path)).map((entry) => entry.path))) : undefined }],
    context: () => one === undefined && chosen.length === 0
      ? [{ label: '最新の情報に更新', icon: <ArrowClockwiseRegular />, keys: 'F5', run: refresh }, { label: '貼り付け', icon: <ClipboardPasteRegular />, keys: 'Ctrl+V', run: act.paste }, { label: '元に戻す', icon: <ArrowUndoRegular />, keys: 'Ctrl+Z', run: act.undo }]
      : [{ label: '開く', icon: <DocumentTextRegular />, keys: 'Enter', run: one === undefined ? undefined : () => openEntry(one) }, { label: 'ダウンロード', icon: <ArrowDownloadRegular />, run: act.save }, { label: 'パスのコピー', icon: <CopyRegular />, run: () => void navigator.clipboard.writeText(chosen.map((entry) => entry.path).join('\n')) }, { label: 'プロパティ', icon: <InfoRegular />, run: () => setPane('details') }],
  };
  const drop = (name: string) => (event: MouseEvent): void => { event.stopPropagation(); const box = event.currentTarget.getBoundingClientRect(); setMenu(menu?.name === name ? null : { name, x: box.left, y: box.bottom + 4 }); };
  const context = (event: MouseEvent, entry?: Entry): void => {
    event.preventDefault(); event.stopPropagation();
    if (entry === undefined) setPicked(new Set()); else if (!picked.has(entry.path)) pick(entry.path, { ctrlKey: false, metaKey: false, shiftKey: false });
    setMenu({ name: 'context', x: Math.min(event.clientX, window.innerWidth - 300), y: Math.min(event.clientY, window.innerHeight - 250) });
  };
  const icons: readonly (readonly [string, ReactNode, (() => void) | undefined, string])[] = [
    ['切り取り (Ctrl+X)', <CutRegular key="x" />, act.cut, folderOnly], ['コピー', <CopyRegular key="c" />, undefined, NOT_YET], ['貼り付け (Ctrl+V)', <ClipboardPasteRegular key="v" />, act.paste, '先に切り取ってください'],
    ['名前の変更 (F2)', <RenameRegular key="r" />, act.rename, folderOnly], ['共有', <ShareRegular key="s" />, undefined, NOT_YET], ['削除 (Delete)', <DeleteRegular key="d" />, act.remove, folderOnly],
  ];
  const iconButtons = (skip: readonly number[]): ReactNode => icons.map(([label, icon, run, why], index) => skip.includes(index) ? null : <button key={label} type="button" className="tool" aria-label={label} title={run === undefined ? `${label} — ${why}` : label} disabled={run === undefined} onClick={() => { setMenu(null); run?.(); }}>{icon}</button>);

  const resize = (index: number) => (event: PointerEvent): void => {
    event.preventDefault(); event.stopPropagation();
    const [start, width] = [event.clientX, widths[index] ?? 100];
    const onMove = (now: globalThis.PointerEvent): void => setWidths((all) => all.map((value, at) => (at === index ? Math.max(60, width + now.clientX - start) : value)));
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', () => window.removeEventListener('pointermove', onMove), { once: true });
  };

  // ---- 描画
  const crumbs = inFolder ? browser.getBreadcrumbs() : [];
  const childrenOf = (path: string): readonly Folder[] => folders.filter((folder) => folder.path !== '' && parentOf(folder.path) === path);
  const branch = (path: string, name: string, depth: number): ReactNode => {
    const below = childrenOf(path);
    const expanded = open.has(path);
    return (
      <li key={path} role="treeitem" aria-expanded={below.length > 0 ? expanded : undefined} aria-selected={inFolder && files.path === path}>
        <div className="node" style={{ paddingLeft: depth * 16 }} {...dropOn(path)}>
          <button type="button" className="twist" aria-label={expanded ? `${name}を閉じる` : `${name}を開く`} style={{ visibility: below.length > 0 ? 'visible' : 'hidden' }} onClick={() => setOpen((now) => { const next = new Set(now); if (!next.delete(path)) next.add(path); return next; })}>{expanded ? <ChevronDownRegular /> : <ChevronRightRegular />}</button>
          <button type="button" className="node-name" onClick={() => go({ at: 'folder', path })}><FolderIcon /><span>{name}</span></button>
        </div>
        {expanded && below.length > 0 && <ul role="group">{below.map((folder) => branch(folder.path, folder.name, depth + 1))}</ul>}
      </li>
    );
  };
  const nameCell = (entry: Entry, size: number): ReactNode => (
    <span className="cell-name">
      {entry.kind === 'directory' ? <FolderIcon size={size} /> : <FileIcon name={entry.name} size={size} />}
      {renaming === entry.path ? (
        <input className="rename" autoFocus aria-label="新しい名前" defaultValue={entry.name} onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}
          onFocus={(event) => event.currentTarget.setSelectionRange(0, entry.name.length - extensionOf(entry.name).length - 1)} onBlur={(event) => { if (renaming !== null) void rename(entry, event.currentTarget.value); }}
          onKeyDown={(event) => { event.stopPropagation(); if (event.nativeEvent.isComposing) return; if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') { event.currentTarget.value = entry.name; event.currentTarget.blur(); } }} />
      ) : <span className="label">{entry.name}</span>}
    </span>
  );
  const excerpt = (hit: SearchHit): ReactNode => {
    const flat = hit.text.replace(/\s+/g, ' ').trim();
    const terms = [...new Set([found.query, ...(found.query.match(/[一-龠々]{2,}|[ァ-ヶー]{2,}|[A-Za-z0-9]{2,}/g) ?? [])])].filter((term) => flat.includes(term)).sort((a, b) => b.length - a.length);
    const start = terms.length === 0 ? 0 : Math.max(0, Math.min(...terms.map((term) => flat.indexOf(term))) - 40);
    const part = flat.slice(start, start + 150);
    const pattern = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    return <>{start > 0 && '…'}{(pattern === '' ? [part] : part.split(new RegExp(`(${pattern})`))).map((text, index) => (index % 2 === 1 ? <mark key={index}>{text}</mark> : text))}{start + 150 < flat.length && '…'}</>;
  };
  const waiting = found.pending + found.failed;
  const title = inFolder ? (files.path === '' ? '書類' : nameOf(files.path)) : place.at === 'trash' ? 'ごみ箱' : '検索結果';
  const count = inFolder ? entries.length : place.at === 'trash' ? bin.items.length : found.hits.length;

  return (
    <div className="explorer" onClick={() => setMenu(null)}>
      <div className="navbar">
        <button type="button" className="tool" aria-label="戻る" title="戻る (Alt+←)" disabled={trail.at === 0} onClick={() => travel(-1)}><ArrowLeftRegular /></button>
        <button type="button" className="tool" aria-label="進む" title="進む (Alt+→)" disabled={trail.at === trail.places.length - 1} onClick={() => travel(1)}><ArrowRightRegular /></button>
        <button type="button" className="tool" aria-label="上へ" title="上へ (Alt+↑)" disabled={!inFolder || files.path === ''} onClick={goUp}><ArrowUpRegular /></button>
        <button type="button" className="tool" aria-label="最新の情報に更新" title="最新の情報に更新 (F5)" onClick={refresh}><ArrowClockwiseRegular /></button>
        {address === null ? (
          <nav className="address" aria-label="アドレス バー" onClick={() => setAddress(inFolder ? files.path : '')}>
            {place.at === 'trash' ? <DeleteRegular /> : place.at === 'search' ? <SearchRegular /> : <FolderIcon />}
            {!inFolder && <span className="crumb-text">{place.at === 'trash' ? 'ごみ箱' : `「${words}」の検索結果 — 書類`}</span>}
            {crumbs.map((crumb, index) => (
              <Fragment key={crumb.path}>
                <button type="button" className="crumb" aria-current={browser.getBreadcrumbProps(index)['aria-current']} onClick={(event) => { event.stopPropagation(); go({ at: 'folder', path: crumb.path }); }}>{crumb.name === '' ? '書類' : crumb.name}</button>
                {childrenOf(crumb.path).length > 0 && <button type="button" className="crumb-next" aria-label={`${crumb.name === '' ? '書類' : crumb.name}の中のフォルダー`} onClick={drop(`crumb:${crumb.path}`)}><ChevronRightRegular /></button>}
              </Fragment>
            ))}
          </nav>
        ) : (
          <form className="address" onSubmit={(event: FormEvent) => { event.preventDefault(); go({ at: 'folder', path: address.replace(/\\/g, '/').replace(/^\/|\/$/g, '') }); }}>
            <input autoFocus aria-label="アドレス" value={address} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setAddress(event.target.value)} onBlur={() => setAddress(null)} onKeyDown={(event) => { if (event.key === 'Escape') setAddress(null); }} />
          </form>
        )}
        <form className="search" role="search" onSubmit={(event) => { event.preventDefault(); if (words.trim() !== '') go({ at: 'search', words: words.trim() }); }}>
          <input ref={searchBox} value={words} maxLength={1000} aria-label="書類の検索" placeholder="書類の検索(中身の文章からも探します)" title="検索 (Ctrl+E)" onChange={(event) => setWords(event.target.value)} />
          {place.at === 'search' && <button type="button" className="tool" aria-label="検索を閉じる" onClick={() => go({ at: 'folder', path: files.path })}><DismissRegular /></button>}
          <button type="submit" className="tool" aria-label="検索"><SearchRegular /></button>
        </form>
      </div>

      <div className="commands" role="toolbar" aria-label="コマンド バー">
        <button type="button" className="tool wide" disabled title={`新規作成 — ${NOT_YET}`}><AddCircleRegular />新規作成<ChevronDownRegular className="tiny" /></button>
        <i />
        {iconButtons([])}
        <i />
        <button type="button" className="tool wide" disabled={!inFolder} onClick={drop('sort')}><ArrowSortRegular />並べ替え<ChevronDownRegular className="tiny" /></button>
        <button type="button" className="tool wide" onClick={drop('view')}><TextBulletListRegular />表示<ChevronDownRegular className="tiny" /></button>
        <button type="button" className="tool wide" disabled={!inFolder} data-on={filter !== '' || undefined} onClick={drop('filter')}><FilterRegular />フィルター<ChevronDownRegular className="tiny" /></button>
        {place.at === 'trash' && <button type="button" className="tool wide" disabled={binItem === undefined} onClick={() => { if (binItem !== undefined) void restore(binItem.id); }}><ArrowUndoRegular />選択した項目を元に戻す</button>}
        <button type="button" className="tool" aria-label="もっと見る" onClick={drop('more')}><MoreHorizontalRegular /></button>
        <span className="gap" />
        <button type="button" className="tool wide" aria-pressed={pane === 'details'} title="詳細ウィンドウ (Alt+Shift+P)" onClick={() => setPane(pane === 'details' ? null : 'details')}><InfoRegular />詳細</button>
        <button type="button" className="tool wide" aria-pressed={pane === 'preview'} title="プレビュー ウィンドウ (Alt+P)" onClick={() => setPane(pane === 'preview' ? null : 'preview')}><PanelRightRegular />プレビュー</button>
      </div>

      <div className="body" data-pane={pane ?? 'none'}>
        <nav className="tree" aria-label="ナビゲーション ウィンドウ">
          <ul role="tree">{branch('', '書類', 0)}</ul>
          <hr />
          <div className="node" aria-selected={place.at === 'trash'}><span className="twist" /><button type="button" className="node-name" onClick={() => go({ at: 'trash' })}><DeleteRegular /><span>ごみ箱</span></button></div>
        </nav>

        <section className="content" aria-label={title} onContextMenu={(event) => { if (inFolder) context(event); }} onClick={(event) => { if (event.target === event.currentTarget) setPicked(new Set()); }}>
          {inFolder && (
            <>
              {layout === 'details' && (
                <div className="heads" style={{ gridTemplateColumns: widths.map((width) => `${width}px`).join(' ') }}>
                  {COLUMNS.map(([key, label], index) => (
                    <button key={key} type="button" aria-label={`${label}で並べ替え`} onClick={() => setSort({ by: key, down: sort.by === key && !sort.down })}>
                      {sort.by === key && <ChevronDownRegular className={sort.down ? 'order' : 'order up'} />}{label}<b onPointerDown={resize(index)} onClick={(event) => event.stopPropagation()} />
                    </button>
                  ))}
                </div>
              )}
              <ul ref={list} className={`items ${layout}`} {...browser.getListProps()} aria-label="項目" aria-multiselectable onKeyDown={onListKey}>
                {entries.map((entry) => {
                  const props = browser.getRowProps(entry);
                  return (
                    <li key={entry.path} {...props} aria-selected={picked.has(entry.path)} data-cut={clip.includes(entry.path) || undefined} title={layout === 'details' ? undefined : `種類: ${typeOf(entry)}\n更新日時: ${dateOf(entry.modifiedAt)}`}
                      style={layout === 'details' ? { gridTemplateColumns: widths.map((width) => `${width}px`).join(' ') } : undefined}
                      onClick={(event) => pick(entry.path, event)} onDoubleClick={() => openEntry(entry)} onContextMenu={(event) => context(event, entry)}
                      draggable={entry.kind === 'file' && renaming === null} onDragStart={(event) => { const paths = picked.has(entry.path) ? chosenFiles.map((item) => item.path) : [entry.path]; event.dataTransfer.setData('application/x-filetto', JSON.stringify(paths)); event.dataTransfer.effectAllowed = 'move'; }}
                      {...(entry.kind === 'directory' ? dropOn(entry.path) : {})}>
                      {nameCell(entry, layout === 'icons' ? 64 : 18)}
                      {layout === 'details' && <><span>{dateOf(entry.modifiedAt)}</span><span>{typeOf(entry)}</span><span className="number">{entry.kind === 'file' ? kilobytes(entry.size) : ''}</span></>}
                    </li>
                  );
                })}
              </ul>
              {entries.length === 0 && !files.loading && <p className="empty">{files.error === null ? 'このフォルダーは空です。' : 'このフォルダーを開けませんでした。'}</p>}
              {files.error !== null && entries.length > 0 && <p className="empty">操作を完了できませんでした。</p>}
            </>
          )}

          {place.at === 'search' && (
            <>
              {found.loading && <p className="empty">検索しています…</p>}
              {!found.loading && found.error !== null && <p className="empty">いまは検索できません。少し待ってから、やり直してください。</p>}
              {!found.loading && found.error === null && found.hits.length === 0 && <p className="empty">検索条件に一致する項目はありません。</p>}
              {!found.loading && waiting > 0 && <details className="waiting"><summary>まだ中身を検索できない書類が {waiting} 個あります</summary>{found.unprocessed.map(({ path }) => <div key={path}>{path}</div>)}</details>}
              {!found.loading && (
                <ul className="hits">
                  {found.hits.map((hit, index) => {
                    const file = hit.files[0];
                    return file === undefined ? null : (
                      <li key={index}>
                        <button {...search.getTargetProps({ hit })} onDoubleClick={() => go({ at: 'folder', path: parentOf(file.path) })}>
                          <FileIcon name={file.name} size={36} />
                          <span className="hit-main"><strong>{file.name}</strong><span className="hit-text">{excerpt(hit)}</span></span>
                          <span className="hit-side"><span>{hit.location.status === 'known' ? hit.location.label : '位置は分かりません'}</span><span>{parentOf(file.path) === '' ? '書類' : parentOf(file.path).replaceAll('/', ' › ')}</span></span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}

          {place.at === 'trash' && (
            <>
              <div className="heads bin"><span>名前</span><span>元の場所</span><span>削除した日時</span><span>サイズ</span><span>完全に消えるまで</span></div>
              <ul className="items details bin" role="listbox" aria-label="ごみ箱の項目">
                {bin.items.map((item) => (
                  <li key={item.id} role="option" aria-selected={picked.has(item.id)} onClick={() => setPicked(new Set([item.id]))} onDoubleClick={() => void restore(item.id)}>
                    <span className="cell-name"><FileIcon name={item.originalPath} size={18} /><span className="label">{nameOf(item.originalPath)}</span></span><span>{parentOf(item.originalPath) || '書類'}</span><span>{dateOf(item.deletedAt)}</span><span className="number">{kilobytes(item.size)}</span><span>{item.remainingDays === null ? '期限なし' : `${item.remainingDays} 日`}</span>
                  </li>
                ))}
              </ul>
              {bin.items.length === 0 && <p className="empty">ごみ箱は空です。</p>}
            </>
          )}
        </section>

        {pane !== null && (
          <aside className="pane" aria-label={pane === 'preview' ? 'プレビュー ウィンドウ' : '詳細ウィンドウ'}>
            {pane === 'preview' && (oneFile !== undefined ? <FilePreview key={oneFile.path} entry={oneFile} />
              : place.at === 'search' && found.selected !== null ? (
                <>
                  <div className="pane-head"><strong>{found.selected.hit.files[0]?.name}</strong><span>{found.selected.hit.location.status === 'known' ? found.selected.hit.location.label : ''}</span><a href={search.contentUrl(found.selected)} download>ダウンロード</a></div>
                  <PassagePreview target={found.selected} />
                </>
              ) : <p className="empty">プレビューを表示するファイルを選択してください。</p>)}
            {pane === 'details' && <Details entry={one} title={title} count={count} />}
          </aside>
        )}
      </div>

      <footer className="status">
        <span>{count} 個の項目</span>
        {chosen.length > 0 && <span>{chosen.length} 個の項目を選択{chosenFiles.length > 0 ? ` ${sizeOf(chosenFiles.reduce((sum, entry) => sum + entry.size, 0))}` : ''}</span>}
        {clip.length > 0 && <span>{clip.length} 個を切り取り中</span>}
        <span className="notice" role="status">{notice}{notice !== '' && undo !== null && <button type="button" onClick={undoLast}>元に戻す</button>}</span>
        <span className="gap" />
        {LAYOUTS.filter(([key]) => key !== 'list').reverse().map(([key, label, icon]) => <button key={key} type="button" className="tool small" aria-label={`${label}で表示`} aria-pressed={layout === key} onClick={() => setLayout(key)}>{icon}</button>)}
      </footer>

      {menu !== null && (
        <div className="popup" style={{ left: menu.x, top: menu.y }} onClick={(event) => event.stopPropagation()}>
          {menu.name === 'context' && chosen.length > 0 && <div className="quick">{iconButtons([2])}</div>}
          <MenuList close={() => setMenu(null)} items={menu.name.startsWith('crumb:') ? childrenOf(menu.name.slice(6)).map((folder) => ({ label: folder.name, icon: <FolderIcon />, run: () => go({ at: 'folder', path: folder.path }) })) : (menus[menu.name]?.() ?? [])} />
        </div>
      )}
    </div>
  );
}

/** 詳細ウィンドウ。選んだ項目の情報と、保管したバージョン */
function Details({ entry, title, count }: { entry: Entry | undefined; title: string; count: number }): ReactNode {
  const [versions, setVersions] = useState<readonly Version[]>([]);
  useEffect(() => {
    let live = true;
    setVersions([]);
    if (entry?.kind === 'file') void versionsOf(entry.path).then((found) => { if (live) setVersions(found); });
    return () => { live = false; };
  }, [entry?.path, entry?.kind]);
  if (entry === undefined) return <div className="facts"><FolderIcon size={96} /><h2>{title}</h2><p>{count} 個の項目</p><p className="quiet">ファイルを 1 つ選ぶと、詳しい情報を表示します。</p></div>;
  return (
    <div className="facts">
      {entry.kind === 'directory' ? <FolderIcon size={96} /> : <FileIcon name={entry.name} size={96} />}
      <h2>{entry.name}</h2>
      <h3>詳細</h3>
      <dl><dt>種類</dt><dd>{entry.kind === 'file' ? badgeOf(entry.name)[0] : typeOf(entry)}</dd>{entry.kind === 'file' && <><dt>サイズ</dt><dd>{sizeOf(entry.size)}</dd></>}<dt>ファイルの場所</dt><dd>{parentOf(entry.path) || '書類'}</dd><dt>更新日時</dt><dd>{dateOf(entry.modifiedAt)}</dd></dl>
      {entry.kind === 'file' && <><h3>以前のバージョン</h3>{versions.length === 0 ? <p className="quiet">保管したバージョンはまだありません。</p> : <ul>{[...versions].reverse().map((version) => <li key={version.versionId}><a download={entry.name} href={`${BASE}/api/versions/${encodeURIComponent(version.versionId)}?path=${encodeURIComponent(entry.path)}`}>{dateOf(version.savedAt)}</a><span>{sizeOf(version.size)}</span></li>)}</ul>}</>}
    </div>
  );
}
