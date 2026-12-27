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

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    navigate: (path) => load(path),
    up() {
      if (state.path === '') return Promise.resolve();
      return load(state.path.split('/').slice(0, -1).join('/'));
    },
    refresh: () => load(state.path),
    select(path) {
      if (state.selectedPath === path) return;
      update({ selectedPath: path });
    },
  };
}
