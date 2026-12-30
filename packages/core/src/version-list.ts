import type { components } from './api-types.js';
import { ERROR_INVALID_RESPONSE } from './client.js';
import type { ApiCall, FilettoError } from './client.js';
import { createStore } from './store.js';

/** 1 つのファイルのバージョンの一覧の状態と取得(F-006 基準 18)。描画はしない */

export type FileVersion = Readonly<components['schemas']['Version']>;

export interface VersionListState {
  /** 一覧のファイル。まだ取得していない間は null */
  readonly path: string | null;
  readonly versions: readonly FileVersion[];
  readonly loading: boolean;
  readonly error: FilettoError | null;
}

export interface VersionList {
  getState(): VersionListState;
  subscribe(listener: (state: VersionListState) => void): () => void;
  /** ファイルのバージョンの一覧を取得する */
  load(path: string): Promise<void>;
  /** そのバージョンの内容の URL */
  getContentUrl(version: FileVersion): string;
}

export function createVersionList(call: ApiCall, base: string): VersionList {
  const store = createStore<VersionListState>({ path: null, versions: [], loading: false, error: null });
  /** 最後に始めた取得の番号。遅れて届いた古い応答で上書きしないために使う */
  let latest = 0;
  return {
    getState: store.getState,
    subscribe: store.subscribe,
    async load(path) {
      latest += 1;
      const ticket = latest;
      store.update({ path, loading: true, error: null, ...(store.getState().path === path ? {} : { versions: [] }) });
      const result = await call('GET', `/api/versions?path=${encodeURIComponent(path)}`);
      if (ticket !== latest) return;
      const versions = result.ok ? (result.body as { versions?: unknown } | null)?.versions : undefined;
      if (Array.isArray(versions)) store.update({ versions: versions as FileVersion[], loading: false });
      else store.update({ loading: false, error: { code: result.ok ? ERROR_INVALID_RESPONSE : result.code } });
    },
    getContentUrl: (version) => `${base}/api/versions/${encodeURIComponent(version.versionId)}?path=${encodeURIComponent(store.getState().path ?? '')}`,
  };
}
