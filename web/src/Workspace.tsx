// タブ 1 つ分の画面。場所・履歴・選択・表示の仕方は、タブごとに独立して持つ
import { Breadcrumb, BreadcrumbButton, BreadcrumbDivider, BreadcrumbItem, Button, Input, MessageBar, MessageBarActions, MessageBarBody, ProgressBar, Tab, TabList, Toolbar, ToolbarButton, ToolbarDivider } from '@fluentui/react-components';
import {
  AddCircleRegular, AppsListRegular, ArrowClockwiseRegular, ArrowDownloadRegular, ArrowLeftRegular, ArrowRightRegular, ArrowSortRegular, ArrowUndoRegular, ArrowUploadRegular, ArrowUpRegular, ClipboardPasteRegular, CopyRegular, CutRegular,
  DeleteRegular, DismissRegular, DocumentTextRegular, FilterRegular, FolderAddRegular, FolderArrowUpRegular, GridRegular, InfoRegular, LinkRegular, MoreHorizontalRegular, PanelRightRegular, RenameRegular, SearchRegular, ShareRegular, TabAddRegular, TextBulletListRegular,
} from '@fluentui/react-icons';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactElement, ReactNode } from 'react';
import type { FileEntry, TrashItem } from '@filetto/core';
import { useFilettoStore } from '@filetto/react';
import * as actions from './actions';
import type { Answer, Outcome, Picked, Source } from './actions';
import { client, contentUrl, operations, readiness, trash } from './client';
import type { Folder } from './client';
import { ContextMenu, MenuButton } from './commands';
import type { Command, Commands } from './commands';
import { useDrop } from './dragging';
import { FolderTree } from './FolderTree';
import { FolderIcon } from './icons';
import { ItemList, NO_SELECTION, selectOnly } from './ItemList';
import type { Layout, Selection, Widths } from './ItemList';
import { errorText, MESSAGES, searchErrorText } from './messages';
import { extensionOf, join, nameOf, parentOf, placeName, ROOT_NAME, sizeOf, sortEntries, typeOf } from './names';
import type { Sort, SortKey } from './names';
import { Details, FilePreview, FullPreview } from './Preview';
import type { FullFile } from './Preview';
import { documentsOf, SearchView } from './SearchView';
import { TrashView } from './TrashView';

export type Place = { readonly at: 'folder'; readonly path: string } | { readonly at: 'search'; readonly words: string } | { readonly at: 'trash' };
type Pane = 'preview' | 'details' | null;

export interface Clip {
  readonly how: 'copy' | 'move';
  readonly sources: readonly Source[];
}

/** 全部のタブが分け合うもの */
export interface Shared {
  readonly folders: Folder;
  readonly clip: Clip | null;
  readonly setClip: (clip: Clip | null) => void;
  readonly notice: string;
  readonly problem: string;
  readonly say: (notice: string, problem?: string) => void;
  /** 操作を行い、結果を知らせて、全部のタブを読み直させる */
  readonly perform: (run: () => Promise<Outcome>) => Promise<Outcome | null>;
  /** 同じ名前の項目の扱いを聞く */
  readonly ask: (names: readonly string[]) => Promise<Answer>;
  /** 変わるたびに読み直す */
  readonly version: number;
  readonly reload: () => void;
  /** タブが最初の一覧を読み終えた */
  readonly onListed: (entries: readonly FileEntry[]) => void;
}

const SORT_NAMES: readonly (readonly [SortKey, string])[] = [['name', '名前'], ['date', '更新日時'], ['type', '種類'], ['size', 'サイズ']];
const LAYOUTS: readonly (readonly [Layout, string, ReactElement])[] = [['icons', '大アイコン', <GridRegular key="i" />], ['list', '一覧', <AppsListRegular key="l" />], ['details', '詳細', <TextBulletListRegular key="d" />]];

/** ブラウザがファイルの共有に対応しているか */
const canShareFiles = (): boolean => typeof navigator.canShare === 'function' && navigator.canShare({ files: [new File([''], 'a.txt', { type: 'text/plain' })] });
const mimeOf = (name: string): string => ({ pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', txt: 'text/plain' })[extensionOf(name)] ?? 'application/octet-stream';

export function Workspace({ active, start, shared, onPlace, onOpenTab }: { active: boolean; start: Place; shared: Shared; onPlace: (place: Place, title: string) => void; onOpenTab: (path: string) => void }): ReactNode {
  const { clip, setClip, perform, ask, say, version } = shared;
  const [browser] = useState(() => client.createFileBrowser({ readiness: true }));
  const [search] = useState(() => client.createDocumentSearch({ match: true }));
  const files = useFilettoStore(browser);
  const found = useFilettoStore(search);
  const bin = useFilettoStore(trash);
  const work = useFilettoStore(operations);
  const waiting = useFilettoStore(readiness);
  const [trail, setTrail] = useState<{ readonly places: readonly Place[]; readonly at: number }>({ places: [start], at: 0 });
  const [selection, setSelection] = useState<Selection>(NO_SELECTION);
  const [sort, setSort] = useState<Sort>({ by: 'name', down: false });
  const [layout, setLayout] = useState<Layout>('details');
  const [filter, setFilter] = useState('');
  const [pane, setPane] = useState<Pane>('preview');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [words, setWords] = useState('');
  const [full, setFull] = useState<FullFile | null>(null);
  /** 失敗の知らせを閉じた場所 */
  const [quiet, setQuiet] = useState<Place | null>(null);
  const widths = useRef<Widths>(new Map());
  const [menu, setMenu] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const place = trail.places[trail.at] ?? start;
  const inFolder = place.at === 'folder';

  /** 移動や操作で行が消えても、フォーカスがページの外へ落ちないようにする */
  const keepFocus = useRef(false);

  // ---- 場所と履歴
  const show = useCallback(async (target: Place): Promise<void> => {
    setSelection(NO_SELECTION);
    setRenaming(null);
    setAddress(null);
    setFilter('');
    if (target.at === 'folder') {
      setWords('');
      await browser.navigate(target.path);
    } else if (target.at === 'trash') {
      setWords('');
      void trash.load();
    } else {
      setWords(target.words);
      say(MESSAGES.searching);
      void search.search(target.words).then(() => {
        const state = search.getState();
        // 続けて検索したときは、最後の検索が終わってから知らせる
        if (state.loading) return;
        if (state.error !== null) say('');
        else if (state.hits.length > 0) say(MESSAGES.found(documentsOf(state.hits).length, state.hits.length));
        else say(state.preparing ? MESSAGES.preparing : MESSAGES.notFound(state.query));
      });
    }
  }, [browser, search, say]);
  const go = (target: Place): void => {
    say('');
    setQuiet(null);
    keepFocus.current = content.current?.contains(document.activeElement) ?? false;
    // 開けなかった場所は、履歴に残さない
    const isMissing = inFolder && !files.loading && files.error?.code === 'not-found' && trail.at > 0;
    const before = trail.places.slice(0, isMissing ? trail.at : trail.at + 1);
    const places = JSON.stringify(target) === JSON.stringify(before.at(-1)) ? before : [...before, target];
    if (isMissing || places !== before) setTrail({ places, at: places.length - 1 });
    void show(target);
  };
  const travel = (step: number): void => {
    const target = trail.places[trail.at + step];
    if (target === undefined) return;
    say('');
    setTrail({ ...trail, at: trail.at + step });
    void show(target);
  };
  const openFolder = (path: string): void => go({ at: 'folder', path });
  const goUp = inFolder && files.path !== '' ? () => openFolder(parentOf(files.path)) : undefined;
  const { onListed } = shared;
  const first = useRef(start);
  useEffect(() => {
    const place = first.current;
    void show(place).then(() => {
      onListed(browser.getState().entries);
      // 前に開いていたフォルダーが無くなっていれば、いちばん上から始める
      if (place.at !== 'folder' || place.path === '' || browser.getState().error?.code !== 'not-found') return;
      setTrail({ places: [{ at: 'folder', path: '' }], at: 0 });
      void browser.navigate('');
    });
  }, [browser, show, onListed]);
  // ほかのタブの操作も含め、変わったら読み直す
  const shownVersion = useRef(version);
  useEffect(() => {
    if (shownVersion.current === version) return;
    shownVersion.current = version;
    void browser.refresh();
  }, [browser, version]);

  // 読み終えたものから、一覧の印を外す
  const isMarked = files.entries.some((entry) => entry.readiness === 'pending');
  useEffect(() => {
    if (active && inFolder && isMarked) void browser.refresh();
  }, [active, inFolder, isMarked, browser, waiting.pending, waiting.failed]);
  // サーバーの走査の前に一覧へ出たファイルは、準備中の件数に入らない。件数が変わらなくても取り直す。件数の取得に一度失敗していても、ここで追い付く
  useEffect(() => {
    if (!active || !inFolder || !isMarked) return;
    const timer = setInterval(() => {
      void browser.refresh();
      void readiness.refresh();
    }, 5000);
    return () => clearInterval(timer);
  }, [active, inFolder, isMarked, browser]);

  const title = place.at === 'trash' ? 'ごみ箱' : place.at === 'search' ? `「${place.words}」の検索結果` : placeName(files.path);
  const report = useRef(onPlace);
  report.current = onPlace;
  useEffect(() => report.current(place, title), [place, title]);

  // ---- 一覧と選択
  const types = useMemo(() => [...new Set(files.entries.map(typeOf))].sort(), [files.entries]);
  const entries = useMemo(() => sortEntries(files.entries.filter((entry) => filter === '' || typeOf(entry) === filter), sort), [files.entries, sort, filter]);
  const chosen = inFolder ? entries.filter((entry) => selection.paths.has(entry.path)) : [];
  const one = chosen.length === 1 ? chosen[0] : undefined;
  const oneFile = one?.kind === 'file' && one.id !== undefined ? { ...one, id: one.id } : undefined;
  const cut = useMemo(() => new Set(clip?.how === 'move' ? clip.sources.map(({ path }) => path) : []), [clip]);

  // 一覧が出たときには、もうキーの操作を受けられるように、描画と同じ間に済ませる
  useLayoutEffect(() => {
    const holder = content.current;
    if (!keepFocus.current || files.loading || holder === null) return;
    // 移った先の一覧に替わるまで待つ
    if (inFolder && files.error === null && place.path !== files.path) return;
    const entrance = inFolder ? (entries.find((entry) => entry.path === selection.focus) ?? entries[0]) : undefined;
    const settle = (): void => {
      const target = holder.querySelector<HTMLElement>(entrance === undefined ? '[data-path] button' : `[data-path="${CSS.escape(entrance.path)}"][tabindex="0"]`);
      if (entrance !== undefined && target === null) return;
      keepFocus.current = false;
      watcher.disconnect();
      const now = document.activeElement;
      if (now === null || now === document.body || (now instanceof HTMLButtonElement && now.disabled)) (target ?? holder).focus();
    };
    // 一覧表は、行を 1 回後の描画で替える
    const watcher = new MutationObserver(settle);
    watcher.observe(holder, { childList: true, subtree: true });
    settle();
    return () => watcher.disconnect();
  });
  const act = async (run: () => Promise<Outcome>, select = true): Promise<Outcome | null> => {
    const outcome = await perform(run);
    if (outcome === null) return null;
    await browser.refresh();
    if (select && outcome.arrived.some((path) => parentOf(path) === browser.getState().path)) setSelection(selectOnly(...outcome.arrived));
    keepFocus.current = true;
    return outcome;
  };
  const openEntry = (entry: FileEntry): void => {
    if (entry.kind === 'directory') openFolder(entry.path);
    else if (entry.id !== undefined) setFull({ ...entry, id: entry.id });
  };
  const closeFull = (): void => {
    setFull(null);
    keepFocus.current = true;
  };

  // ---- 操作
  const receive = (picked: Picked | Promise<Picked>, folder: string): void => void act(async () => actions.upload(await picked, folder, ask));
  const moveTo = (sources: readonly Source[], folder: string): void => {
    if (sources.every(({ path }) => parentOf(path) === folder || path === folder)) return;
    void act(() => actions.place('move', sources, folder, ask), false);
  };
  const dropOn = useDrop({ onMove: moveTo, onUpload: (data, folder) => receive(actions.readDropped(data), folder) });
  const paste = (folder: string): void => {
    if (clip === null) return;
    if (clip.how === 'move') setClip(null);
    void act(() => actions.place(clip.how, clip.sources, folder, ask));
  };
  const newFolder = async (): Promise<void> => {
    const outcome = await act(() => actions.createFolder(files.path));
    if (outcome?.arrived[0] !== undefined) setRenaming(outcome.arrived[0]);
  };
  const finishRename = async (entry: FileEntry, name: string | null): Promise<string> => {
    const next = name?.trim() ?? '';
    const outcome = next !== '' && next !== entry.name ? await act(() => actions.rename(entry, next)) : null;
    // 理由は入力欄の下に出すので、下の帯には出さない
    if (outcome !== null && outcome.problem !== '') {
      say('');
      return outcome.problem.replace(`${entry.name}: `, '');
    }
    setRenaming(null);
    keepFocus.current = true;
    return '';
  };
  const restore = async (items: readonly TrashItem[]): Promise<void> => {
    const problems: string[] = [];
    const restored: string[] = [];
    for (const { id, originalPath } of items) {
      await trash.restore(id);
      const { error } = trash.getState();
      if (error === null) restored.push(originalPath);
      else problems.push(error.code === 'conflict' ? MESSAGES.restoreConflict(originalPath) : items.length === 1 ? errorText(error.code) : `${originalPath}: ${errorText(error.code)}`);
    }
    keepFocus.current = true;
    if (restored.length > 0) shared.reload();
    say(restored.length === 0 ? '' : restored.length === 1 ? MESSAGES.restored(restored[0] ?? '') : MESSAGES.restoredMany(restored.length), problems.join('、'));
  };
  /** 「書類」から始まる場所も、その下からの場所も受ける */
  const openAddress = (text: string): void => {
    const parts = text.replaceAll('\\', '/').split('/').map((part) => part.trim()).filter((part) => part !== '');
    openFolder((parts[0] === ROOT_NAME ? parts.slice(1) : parts).join('/'));
  };
  const share = async (): Promise<void> => {
    try {
      const contents = await Promise.all(
        chosen.map(async (entry) => {
          const response = await fetch(contentUrl(entry.id ?? ''));
          if (!response.ok) throw new Error(entry.name);
          return new File([await response.blob()], entry.name, { type: mimeOf(entry.name) });
        }),
      );
      await navigator.share({ files: contents });
    } catch (error) {
      // 利用者が共有をやめたときは、誤りではない
      if ((error as Error).name !== 'AbortError') say('', '共有できませんでした');
    }
  };
  const download = (id: string): void => {
    const link = document.createElement('a');
    link.href = contentUrl(id);
    link.download = '';
    link.click();
  };

  const idle = !work.running;
  const some = chosen.length > 0;
  const togglePane = (which: Exclude<Pane, null>): void => setPane(pane === which ? null : which);
  const [shareable] = useState(canShareFiles);
  const onlyFiles = some && chosen.every((entry) => entry.kind === 'file' && entry.id !== undefined);
  const SELECT_FIRST = '先に項目を選んでください';
  const commands = {
    cut: { label: '切り取り', icon: <CutRegular />, keys: 'Ctrl+X', why: SELECT_FIRST, run: some ? () => setClip({ how: 'move', sources: chosen }) : undefined },
    copy: { label: 'コピー', icon: <CopyRegular />, keys: 'Ctrl+C', why: SELECT_FIRST, run: some ? () => setClip({ how: 'copy', sources: chosen }) : undefined },
    paste: { label: '貼り付け', icon: <ClipboardPasteRegular />, keys: 'Ctrl+V', why: '先に切り取りかコピーをしてください', run: inFolder && idle && clip !== null ? () => paste(files.path) : undefined },
    rename: { label: '名前の変更', icon: <RenameRegular />, keys: 'F2', why: '項目を 1 つ選んでください', run: idle && one !== undefined ? () => setRenaming(one.path) : undefined },
    share: { label: '共有', icon: <ShareRegular />, why: shareable ? 'ファイルを選んでください(フォルダーは共有できません)' : 'このブラウザは、ファイルの共有に対応していません', run: shareable && onlyFiles ? () => void share() : undefined },
    remove: { label: '削除', icon: <DeleteRegular />, keys: 'Delete', why: SELECT_FIRST, run: idle && some ? () => { setSelection(NO_SELECTION); void act(() => actions.remove(chosen)); } : undefined },
    undo: { label: '元に戻す', icon: <ArrowUndoRegular />, keys: 'Ctrl+Z', why: '元に戻せる操作がありません', run: idle && work.undoable !== null ? () => void act(actions.undo) : undefined },
    refresh: { label: '最新の情報に更新', icon: <ArrowClockwiseRegular />, keys: 'F5', run: () => { say(''); if (place.at === 'search') void show(place); else shared.reload(); } },
    selectAll: { label: 'すべて選択', keys: 'Ctrl+A', run: inFolder && entries.length > 0 ? () => setSelection(selectOnly(...entries.map((entry) => entry.path))) : undefined },
    properties: { label: 'プロパティ', icon: <InfoRegular />, run: () => setPane('details') },
    uploadFiles: { label: 'ファイルのアップロード', icon: <ArrowUploadRegular />, run: inFolder && idle ? () => fileInput.current?.click() : undefined },
  } satisfies Record<string, Command>;
  const addFolder = inFolder && idle ? () => void newFolder() : undefined;
  const contextCommands = (): Commands =>
    some
      ? [
          { label: '開く', icon: <DocumentTextRegular />, keys: 'Enter', run: one === undefined ? undefined : () => openEntry(one) },
          ...(one?.kind === 'directory' ? [{ label: '新しいタブで開く', icon: <TabAddRegular />, run: () => onOpenTab(one.path) }] : []),
          '-', commands.cut, commands.copy,
          ...(one?.kind === 'directory' ? [{ ...commands.paste, run: idle && clip !== null ? () => paste(one.path) : undefined }] : []),
          commands.rename, commands.share, commands.remove, '-',
          { label: 'ダウンロード', icon: <ArrowDownloadRegular />, why: 'ファイルを 1 つ選んでください', run: oneFile === undefined ? undefined : () => download(oneFile.id) },
          { label: 'パスのコピー', icon: <LinkRegular />, run: () => void navigator.clipboard.writeText(chosen.map((entry) => entry.path).join('\n')).catch(() => say('', 'パスをコピーできませんでした')) },
          commands.properties,
        ]
      : [{ label: '新しいフォルダー', icon: <FolderAddRegular />, run: addFolder }, commands.uploadFiles, commands.paste, '-', commands.undo, commands.refresh, '-', commands.properties];
  const onContextMenu = (event: MouseEvent, entry?: FileEntry): void => {
    if (event.target instanceof HTMLInputElement) return;
    event.preventDefault();
    event.stopPropagation();
    if (entry === undefined) setSelection(NO_SELECTION);
    else if (!selection.paths.has(entry.path)) setSelection(selectOnly(entry.path));
    setMenu({ x: event.clientX, y: event.clientY });
  };

  // ---- キー。押したボタンが消えてフォーカスが外れても効くように、ページ全体で受ける
  const onKey = (event: globalThis.KeyboardEvent): void => {
    const target = event.target instanceof Element ? event.target : document.body;
    if (target.closest('[role="menu"], [role="dialog"]') !== null) return;
    const isTyping = target.closest('input, textarea') !== null;
    const isControl = event.ctrlKey || event.metaKey;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const run = (action: (() => void) | undefined): void => {
      event.preventDefault();
      action?.();
    };
    if (event.altKey) {
      const action = { ArrowUp: goUp, ArrowLeft: () => travel(-1), ArrowRight: () => travel(1), d: () => setAddress(files.path), p: () => togglePane(event.shiftKey ? 'details' : 'preview') }[key];
      if (action !== undefined || key === 'ArrowUp') run(action);
      return;
    }
    if (key === 'F5' && !isControl) return run(commands.refresh.run);
    if (isControl && (key === 'e' || key === 'f')) return run(() => searchBox.current?.select());
    if (isTyping) return;
    // 右のウィンドウで選んだ文字のコピーは、ブラウザに任せる
    if (isControl && key === 'c' && window.getSelection()?.isCollapsed === false) return;
    const command = (isControl ? { a: commands.selectAll, c: commands.copy, x: commands.cut, v: commands.paste, z: commands.undo } : { F2: commands.rename, Delete: commands.remove, Backspace: { run: () => travel(-1) }, Escape: { run: () => setClip(null) } })[key as never] as { run?: () => void } | undefined;
    if (command !== undefined) run(command.run);
  };
  const latestKey = useRef(onKey);
  latestKey.current = onKey;
  useEffect(() => {
    if (!active) return;
    const listen = (event: globalThis.KeyboardEvent): void => latestKey.current(event);
    window.addEventListener('keydown', listen);
    return () => window.removeEventListener('keydown', listen);
  }, [active]);

  // ---- 描画
  const tool = (command: Command): ReactNode => (
    <ToolbarButton aria-label={command.label} title={command.run === undefined ? `${command.label} — ${command.why}` : `${command.label}${command.keys === undefined ? '' : ` (${command.keys})`}`} icon={command.icon ?? null} disabled={command.run === undefined} onClick={command.run} />
  );
  const step = (label: string, keys: string, icon: ReactElement, run: (() => void) | undefined): ReactNode => <Button appearance="subtle" aria-label={label} title={`${label} (${keys})`} icon={icon} disabled={run === undefined} onClick={run} />;
  const crumbs = inFolder ? browser.getBreadcrumbs() : [];
  const problem = shared.problem || (place.at === 'search' ? searchErrorText(found.error?.code) : place.at === 'folder' && files.error?.code === 'not-found' ? MESSAGES.noPlace(join(ROOT_NAME, place.path)) : errorText(place.at === 'folder' ? files.error?.code : bin.errorItemId === null ? bin.error?.code : undefined));
  const count = inFolder ? entries.length : bin.items.length;
  const sent = work.items.reduce((sum, item) => sum + item.loaded, 0);
  const total = work.items.reduce((sum, item) => sum + item.size, 0);
  const input = (ref: typeof fileInput, label: string, extra: object): ReactNode => (
    <input ref={ref} type="file" multiple hidden aria-label={label} {...extra} onChange={(event) => { const { files: list } = event.target; if (list !== null && list.length > 0) receive(actions.pickedFrom(list), files.path); event.target.value = ''; }} />
  );

  return (
    <div className="workspace" hidden={!active}>
      <div className="navigation">
        {step('戻る', 'Alt+←', <ArrowLeftRegular />, trail.at > 0 ? () => travel(-1) : undefined)}
        {step('進む', 'Alt+→', <ArrowRightRegular />, trail.at < trail.places.length - 1 ? () => travel(1) : undefined)}
        {step('上へ', 'Alt+↑', <ArrowUpRegular />, goUp)}
        {step('最新の情報に更新', 'F5', <ArrowClockwiseRegular />, commands.refresh.run)}
        <div className="address" onClick={(event) => { if (address === null && (event.target as Element).closest('button') === null) setAddress(files.path); }}>
          {address === null ? (
            <Breadcrumb aria-label="アドレス バー" size="small">
              {!inFolder && <BreadcrumbItem><span className="crumb-text">{title}</span></BreadcrumbItem>}
              {crumbs.map((crumb, index) => (
                <Fragment key={crumb.path}>
                  {index > 0 && <BreadcrumbDivider />}
                  <BreadcrumbItem>
                    <BreadcrumbButton current={index === crumbs.length - 1} {...(index === 0 ? { icon: <FolderIcon /> } : {})} onClick={() => openFolder(crumb.path)}>{index === 0 ? ROOT_NAME : crumb.name}</BreadcrumbButton>
                  </BreadcrumbItem>
                </Fragment>
              ))}
            </Breadcrumb>
          ) : (
            <Input className="address-input" appearance="filled-lighter" autoFocus aria-label="アドレス" value={address} onFocus={(event) => event.target.select()} onChange={(_event, data) => setAddress(data.value)} onBlur={() => setAddress(null)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Escape') setAddress(null);
                if (event.key === 'Enter') openAddress(address);
              }} />
          )}
        </div>
        <form className="search" role="search" onSubmit={(event) => { event.preventDefault(); if (words.trim() !== '') go({ at: 'search', words: words.trim() }); }}>
          <Input input={{ ref: searchBox }} type="search" value={words} maxLength={1000} autoComplete="off" aria-label={MESSAGES.searchLabel} placeholder={`${ROOT_NAME}の検索(中身の文章からも探します)`} onChange={(_event, data) => setWords(data.value)} />
          <Button type="submit" appearance="subtle" aria-label={MESSAGES.search} icon={<SearchRegular />} />
          {place.at === 'search' && <Button appearance="subtle" aria-label="検索を閉じる" title="検索を閉じる" icon={<DismissRegular />} onClick={() => openFolder(files.path)} />}
        </form>
      </div>

      <Toolbar className="commands" aria-label="コマンド バー" size="small">
        <MenuButton label="新規作成" icon={<AddCircleRegular />} disabled={!inFolder} commands={[{ label: 'フォルダー', icon: <FolderAddRegular />, run: addFolder }, '-', commands.uploadFiles, { label: 'フォルダーのアップロード', icon: <FolderArrowUpRegular />, run: idle ? () => folderInput.current?.click() : undefined }]} />
        <ToolbarDivider />
        {tool(commands.cut)}
        {tool(commands.copy)}
        {tool(commands.paste)}
        {tool(commands.rename)}
        {tool(commands.share)}
        {tool(commands.remove)}
        <ToolbarDivider />
        <MenuButton label="並べ替え" icon={<ArrowSortRegular />} disabled={!inFolder} commands={[...SORT_NAMES.map(([by, label]) => ({ label, checked: sort.by === by, run: () => setSort({ ...sort, by }) })), '-', { label: '昇順', checked: !sort.down, run: () => setSort({ ...sort, down: false }) }, { label: '降順', checked: sort.down, run: () => setSort({ ...sort, down: true }) }]} />
        <MenuButton label="表示" icon={<TextBulletListRegular />} commands={[...LAYOUTS.map(([key, label, icon]) => ({ label, icon, checked: layout === key, run: () => setLayout(key) })), '-', { label: '詳細ウィンドウ', keys: 'Alt+Shift+P', checked: pane === 'details', toggle: true, run: () => togglePane('details') }, { label: 'プレビュー ウィンドウ', keys: 'Alt+P', checked: pane === 'preview', toggle: true, run: () => togglePane('preview') }]} />
        <MenuButton isOn={filter !== ''} label="フィルター" icon={<FilterRegular />} disabled={!inFolder} commands={[{ label: 'すべて', checked: filter === '', run: () => setFilter('') }, '-', ...types.map((type) => ({ label: type, checked: filter === type, run: () => setFilter(type) }))]} />
        <MenuButton compact label="もっと見る" icon={<MoreHorizontalRegular />} commands={[commands.undo, '-', commands.selectAll, { label: '選択解除', run: some ? () => setSelection(NO_SELECTION) : undefined }, { label: '選択の切り替え', run: inFolder ? () => setSelection(selectOnly(...entries.filter((entry) => !selection.paths.has(entry.path)).map((entry) => entry.path))) : undefined }]} />
      </Toolbar>

      <div role="alert" className="problem">
        {problem !== '' && quiet !== place && (
          <MessageBar intent="error">
            <MessageBarBody>{problem}</MessageBarBody>
            <MessageBarActions containerAction={<Button appearance="transparent" size="small" icon={<DismissRegular />} aria-label={MESSAGES.close} title={MESSAGES.close} onClick={() => (shared.problem === '' ? setQuiet(place) : say(shared.notice))} />} />
          </MessageBar>
        )}
      </div>

      <div className="body">
        <div className="tree">
          <FolderTree root={shared.folders} current={inFolder ? files.path : null} onOpen={openFolder} dropOn={dropOn} />
          <Button className="bin" appearance={place.at === 'trash' ? 'secondary' : 'subtle'} icon={<DeleteRegular />} onClick={() => go({ at: 'trash' })}>ごみ箱</Button>
        </div>

        {place.at === 'search' && <SearchView search={search} onAgain={() => void show(place)} onEnlarge={setFull} />}
        {place.at === 'trash' && <div ref={content} tabIndex={-1} className="content"><TrashView onRestore={(items) => void restore(items)} /></div>}
        {inFolder && (
          <div ref={content} tabIndex={-1} className="content" onContextMenu={(event) => onContextMenu(event)} onClick={(event) => { if ((event.target as Element).closest('[data-path], [role="columnheader"]') === null) setSelection(NO_SELECTION); }} {...dropOn(files.path)}>
            <ItemList entries={entries} layout={layout} sort={sort} onSort={setSort} selection={selection} onSelect={setSelection} onOpen={openEntry} onContextMenu={onContextMenu} renaming={renaming} onRename={finishRename} widths={widths.current} cut={cut} dropOn={dropOn} />
            {entries.length === 0 && !files.loading && files.error === null && <p className="empty">このフォルダーは空です</p>}
          </div>
        )}
        {inFolder && pane !== null && (
          <aside className="pane" aria-label={pane === 'preview' ? 'プレビュー ウィンドウ' : '詳細ウィンドウ'}>
            <TabList size="small" aria-label="ウィンドウの内容" selectedValue={pane} onTabSelect={(_event, data) => setPane(data.value as Pane)}>
              <Tab value="preview">プレビュー</Tab>
              <Tab value="details">詳細</Tab>
            </TabList>
            {pane === 'details' || chosen.length > 1 ? <Details entries={chosen} folder={files.path} count={count} /> : oneFile !== undefined ? <FilePreview key={`${oneFile.path} ${oneFile.modifiedAt}`} entry={oneFile} /> : <p className="empty">プレビューを表示するファイルを選択してください</p>}
          </aside>
        )}
      </div>

      <footer className="status" role="contentinfo">
        {place.at !== 'search' && <span>{inFolder && filter !== '' ? `${files.entries.length} 個中 ${count} 個を表示` : `${count} 個の項目`}</span>}
        {some && <span>{chosen.length} 個の項目を選択</span>}
        {chosen.some((entry) => entry.kind === 'file') && <span>{sizeOf(chosen.reduce((sum, entry) => sum + (entry.kind === 'file' ? entry.size : 0), 0))}</span>}
        <span role="status">{active && shared.notice}</span>
        {shared.notice !== '' && inFolder && commands.undo.run !== undefined && <Button size="small" appearance="transparent" onClick={commands.undo.run}>元に戻す</Button>}
        {(waiting.pending > 0 || waiting.preparing) && <span className="quiet">{waiting.pending > 0 ? MESSAGES.waiting(waiting.pending) : MESSAGES.starting}</span>}
        {work.running && work.kind === 'upload' && <ProgressBar className="progress" aria-label="アップロードの進み具合" value={total === 0 ? 0 : sent / total} />}
      </footer>

      {input(fileInput, 'アップロードするファイル', {})}
      {input(folderInput, 'アップロードするフォルダー', { webkitdirectory: '' })}
      {full !== null && <FullPreview entry={full} onClose={closeFull} />}
      {menu !== null && <ContextMenu at={menu} commands={contextCommands()} onClose={() => setMenu(null)} />}
    </div>
  );
}
