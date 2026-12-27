import { ERROR_INVALID_RESPONSE } from './client.js';
import type { ApiGet, FileEntry, FilettoError } from './client.js';

/**
 * ファイルの一覧の状態と操作(F-004 基準 2・3)。描画はしない。
 * 操作は例外を投げず、誤りは state.error に入る。誤りのときも、直前の一覧を保つ。
 */

export interface FileBrowserState {
  /** 現在のパス(ルートは '') */
  readonly path: string;
  readonly entries: readonly FileEntry[];
  readonly loading: boolean;
  readonly error: FilettoError | null;
  readonly selectedPath: string | null;
}

export interface FileBrowser {
  /** いまの状態。状態が変わらない間は、同じ参照を返す */
  getState(): FileBrowserState;
  /** 状態が変わるたびに呼ばれる。戻り値は購読の解除 */
  subscribe(listener: (state: FileBrowserState) => void): () => void;
  /** そのディレクトリへ移動して一覧を取得する */
  navigate(path: string): Promise<void>;
  /** 1 つ上のディレクトリへ移動する。ルートでは何もしない */
  up(): Promise<void>;
  /** 現在のパスを取得し直す */
  refresh(): Promise<void>;
  /** 一覧の中のエントリを選ぶ(null は選択の解除) */
  select(path: string | null): void;
  /** 一覧の要素へ展開する属性の組 */
  getListProps(): ListProps;
  /** 行の要素へ展開する属性の組 */
  getRowProps(entry: FileEntry): RowProps;
  /** ルートから現在のディレクトリまで。先頭はルート */
  getBreadcrumbs(): readonly Breadcrumb[];
  /** getBreadcrumbs() の index 番目の要素へ展開する属性の組 */
  getBreadcrumbProps(index: number): BreadcrumbProps;
  /** 操作のボタンへ展開する属性の組 */
  getActionProps(action: FileBrowserAction): ActionProps;
}

/** キーボードの出来事のうち、コアが使う部分(DOM の出来事も、枠組みが包んだ出来事も渡せる) */
export interface KeyLike {
  readonly key: string;
  preventDefault?(): void;
}

export interface ListProps {
  readonly role: 'listbox';
  readonly tabIndex: 0;
  readonly 'aria-busy': boolean;
  /** 選ばれている行の id。選択が無ければ undefined */
  readonly 'aria-activedescendant': string | undefined;
  onKeyDown(event: KeyLike): void;
}

export interface RowProps {
  readonly id: string;
  readonly role: 'option';
  readonly 'aria-selected': boolean;
  readonly 'data-kind': 'file' | 'directory';
  /** その行を選ぶ */
  onClick(): void;
  /** ディレクトリなら、そこへ移動する */
  onDoubleClick(): void;
}

export interface Breadcrumb {
  readonly name: string;
  readonly path: string;
}

export interface BreadcrumbProps {
  /** 現在のディレクトリのパンくずだけ 'page' */
  readonly 'aria-current': 'page' | undefined;
  onClick(): void;
}

export type FileBrowserAction = 'up' | 'refresh';

export interface ActionProps {
  readonly type: 'button';
  readonly disabled: boolean;
  readonly 'aria-disabled': boolean;
  onClick(): void;
}

/** 1 ページに置いた実体ごとに、行の id が重ならないようにする */
let instances = 0;

/** パスから、HTML の id に使える文字だけの列を作る(同じパスは同じ列、違うパスは違う列) */
function idPartOf(path: string): string {
  let part = '';
  for (let index = 0; index < path.length; index += 1) part += path.charCodeAt(index).toString(16).padStart(4, '0');
  return part;
}

function listingOf(body: unknown): { path: string; entries: readonly FileEntry[] } | null {
  const candidate = body as { path?: unknown; entries?: unknown } | null;
  if (typeof candidate?.path !== 'string' || !Array.isArray(candidate.entries)) return null;
  return { path: candidate.path, entries: candidate.entries as FileEntry[] };
}

export function createFileBrowser(get: ApiGet): FileBrowser {
  let state: FileBrowserState = { path: '', entries: [], loading: false, error: null, selectedPath: null };
  const listeners = new Set<(state: FileBrowserState) => void>();
  /** 最後に始めた取得の番号。遅れて届いた古い応答で上書きしないために使う */
  let latest = 0;
  instances += 1;
  const prefix = `filetto-${instances}-row-`;
  const rowIdOf = (path: string): string => `${prefix}${idPartOf(path)}`;

  const update = (patch: Partial<FileBrowserState>): void => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        // 購読者の失敗で、ほかの購読者と操作を止めない
      }
    }
  };

  const load = async (path: string): Promise<void> => {
    latest += 1;
    const ticket = latest;
    update({ loading: true });
    const result = await get(`/api/files?path=${encodeURIComponent(path)}`);
    if (ticket !== latest) return;
    if (!result.ok) {
      update({ loading: false, error: { code: result.code } });
      return;
    }
    const listing = listingOf(result.body);
    if (listing === null) {
      update({ loading: false, error: { code: ERROR_INVALID_RESPONSE } });
      return;
    }
    update({ path: listing.path, entries: listing.entries, loading: false, error: null, selectedPath: null });
  };

  const select = (path: string | null): void => {
    if (state.selectedPath === path) return;
    update({ selectedPath: path });
  };

  const up = (): Promise<void> => {
    if (state.path === '') return Promise.resolve();
    return load(state.path.split('/').slice(0, -1).join('/'));
  };

  const breadcrumbs = (): Breadcrumb[] => {
    const crumbs: Breadcrumb[] = [{ name: '', path: '' }];
    if (state.path === '') return crumbs;
    const names = state.path.split('/');
    names.forEach((name, index) => crumbs.push({ name, path: names.slice(0, index + 1).join('/') }));
    return crumbs;
  };

  /** 一覧にフォーカスがあるときのキー操作(基準 5)。上下・Home・End で選択を動かし、ディレクトリの行の Enter で移動する */
  const onKeyDown = (event: KeyLike): void => {
    const entries = state.entries;
    const current = entries.findIndex((entry) => entry.path === state.selectedPath);
    const last = entries.length - 1;
    let target: number | undefined;
    if (event.key === 'ArrowDown') target = current < 0 ? 0 : Math.min(current + 1, last);
    else if (event.key === 'ArrowUp') target = current < 0 ? last : Math.max(current - 1, 0);
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = last;
    else if (event.key === 'Enter') {
      const entry = entries[current];
      if (entry === undefined || entry.kind !== 'directory') return;
      event.preventDefault?.();
      void load(entry.path);
      return;
    }
    if (target === undefined) return;
    const entry = entries[target];
    if (entry === undefined) return;
    event.preventDefault?.();
    select(entry.path);
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    navigate: (path) => load(path),
    up,
    refresh: () => load(state.path),
    select,
    getListProps: () => ({
      role: 'listbox',
      tabIndex: 0,
      'aria-busy': state.loading,
      'aria-activedescendant': state.selectedPath === null ? undefined : rowIdOf(state.selectedPath),
      onKeyDown,
    }),
    getRowProps: (entry) => ({
      id: rowIdOf(entry.path),
      role: 'option',
      'aria-selected': state.selectedPath === entry.path,
      'data-kind': entry.kind,
      onClick: () => select(entry.path),
      onDoubleClick: () => {
        if (entry.kind === 'directory') void load(entry.path);
      },
    }),
    getBreadcrumbs: breadcrumbs,
    getBreadcrumbProps(index) {
      const crumbs = breadcrumbs();
      const crumb = crumbs[index];
      return {
        'aria-current': crumb !== undefined && index === crumbs.length - 1 ? 'page' : undefined,
        onClick: () => {
          if (crumb !== undefined) void load(crumb.path);
        },
      };
    },
    getActionProps(action) {
      const disabled = state.loading || (action === 'up' && state.path === '');
      return {
        type: 'button',
        disabled,
        'aria-disabled': disabled,
        onClick: () => {
          if (disabled) return;
          void (action === 'up' ? up() : load(state.path));
        },
      };
    },
  };
}
