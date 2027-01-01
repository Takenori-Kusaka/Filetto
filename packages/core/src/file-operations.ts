import { ERROR_INVALID_RESPONSE } from './client.js';
import type { ApiCall, ApiResult, ApiUpload, FilettoError } from './client.js';
import { createStore } from './store.js';

/**
 * ファイルとフォルダーを変える操作と、その進み具合・取り消し(F-006 基準 15〜17)。描画はしない。
 * 操作は例外を投げず、項目ごとの誤りは state.items に入る。一覧やゴミ箱の状態は変えない(取り直すのは使う側)。
 */

export type FileOperationKind = 'create-folder' | 'upload' | 'copy' | 'move' | 'remove' | 'undo';

export interface FileOperationItem {
  /** 元のパス。作成とアップロードでは、作る先のパス */
  readonly path: string;
  /** コピーと移動の先のパス。ほかは null */
  readonly to: string | null;
  readonly status: 'waiting' | 'running' | 'done' | 'failed';
  readonly error: FilettoError | null;
  /** アップロードで送ったバイト数。ほかは 0 */
  readonly loaded: number;
  /** アップロードの大きさ。ほかは 0 */
  readonly size: number;
}

export interface FileOperationsState {
  /** いまの、または直前の操作 */
  readonly kind: FileOperationKind | null;
  readonly running: boolean;
  readonly items: readonly FileOperationItem[];
  /** 取り消せる直前の操作と、その成功した項目の数 */
  readonly undoable: { readonly kind: Exclude<FileOperationKind, 'undo'>; readonly count: number } | null;
}

export interface UploadFile {
  /** 置く先のパス */
  readonly path: string;
  readonly content: Blob;
}

export interface CopyItem {
  readonly from: string;
  readonly to: string;
}

export interface MoveItem extends CopyItem {
  readonly kind: 'file' | 'directory';
}

export interface RemoveItem {
  readonly path: string;
  readonly kind: 'file' | 'directory';
}

export interface FileOperations {
  /** いまの状態。状態が変わらない間は、同じ参照を返す */
  getState(): FileOperationsState;
  /** 状態が変わるたびに呼ばれる。戻り値は購読の解除 */
  subscribe(listener: (state: FileOperationsState) => void): () => void;
  createFolder(path: string): Promise<void>;
  upload(files: readonly UploadFile[]): Promise<void>;
  copy(items: readonly CopyItem[]): Promise<void>;
  /** 移動と、名前の変更 */
  move(items: readonly MoveItem[]): Promise<void>;
  /** ゴミ箱へ移動する。内容を消す操作ではない */
  remove(items: readonly RemoveItem[]): Promise<void>;
  /** 直前の 1 回の操作の、成功した項目を取り消す */
  undo(): Promise<void>;
  /**
   * work の中の操作を、undo の 1 回分にまとめる(例: 置き換える項目をゴミ箱へ移してから、コピーする)。
   * work が投げたら、それまでの分をまとめて投げ直す。中で呼んだ undo は何もしない
   */
  group<T>(work: () => Promise<T>): Promise<T>;
}

/** 1 つの項目の仕事。send の応答から、取り消しの仕事を作る(応答が約束の形でなければ null) */
interface Job {
  readonly path: string;
  readonly to?: string;
  readonly size?: number;
  send(onProgress: (loaded: number) => void): Promise<ApiResult>;
  inverse(body: unknown): Job | null;
}

const textOf = (body: unknown, name: string): string | null => {
  const value = (body as Record<string, unknown> | null)?.[name];
  return typeof value === 'string' ? value : null;
};

export function createFileOperations(call: ApiCall, upload: ApiUpload): FileOperations {
  const store = createStore<FileOperationsState>({ kind: null, running: false, items: [], undoable: null });
  /** 取り消しの仕事。行う順に並ぶ */
  let undoJobs: readonly Job[] = [];
  /** まとめの中で、ここまでに成功した項目の取り消し。まとめの外では null */
  let grouped: readonly Job[] | null = null;

  const removeJob = ({ path, kind }: RemoveItem): Job => ({
    path,
    send: () => call('DELETE', `/api/${kind === 'file' ? 'files' : 'folders'}?path=${encodeURIComponent(path)}`),
    inverse(body) {
      const id = textOf(body, 'id');
      return id === null ? null : { path, send: () => call('POST', `/api/trash/${encodeURIComponent(id)}/restore`), inverse: () => removeJob({ path, kind }) };
    },
  });
  const moveJob = ({ from, to, kind }: MoveItem): Job => ({
    path: from,
    to,
    send: () => call('POST', `/api/${kind === 'file' ? 'files' : 'folders'}/move`, { from, to }),
    inverse(body) {
      const arrived = textOf(body, 'to');
      return arrived === null ? null : moveJob({ from: arrived, to: from, kind });
    },
  });
  /** 作ったものの取り消しは、ゴミ箱への移動 */
  const removeMade = (path: string | null, kind: string | null): Job | null => (path === null || (kind !== 'file' && kind !== 'directory') ? null : removeJob({ path, kind }));

  const run = async (kind: FileOperationKind, jobs: readonly Job[]): Promise<void> => {
    if (store.getState().running || jobs.length === 0 || (kind === 'undo' && grouped !== null)) return;
    const change = (index: number, patch: Partial<FileOperationItem>): void =>
      store.update({ items: store.getState().items.map((item, at) => (at === index ? { ...item, ...patch } : item)) });
    store.update({ kind, running: true, items: jobs.map((job) => ({ path: job.path, to: job.to ?? null, status: 'waiting', error: null, loaded: 0, size: job.size ?? 0 })) });

    const inverses: Job[] = [];
    const failed: Job[] = [];
    for (const [index, job] of jobs.entries()) {
      change(index, { status: 'running' });
      const result = await job.send((loaded) => change(index, { loaded }));
      const inverse = result.ok ? job.inverse(result.body) : null;
      if (inverse === null) {
        failed.push(job);
        change(index, { status: 'failed', error: { code: result.ok ? ERROR_INVALID_RESPONSE : result.code }, loaded: 0 });
      } else {
        inverses.unshift(inverse);
        change(index, { status: 'done', loaded: job.size ?? 0 });
      }
    }

    const { undoable } = store.getState();
    if (kind === 'undo') {
      undoJobs = failed;
      store.update({ running: false, undoable: undoable === null || failed.length === 0 ? null : { kind: undoable.kind, count: failed.length } });
    } else if (inverses.length === 0) {
      store.update({ running: false });
    } else {
      undoJobs = [...inverses, ...(grouped ?? [])];
      if (grouped !== null) grouped = undoJobs;
      store.update({ running: false, undoable: { kind, count: undoJobs.length } });
    }
  };

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    createFolder: (path) => run('create-folder', [{ path, send: () => call('POST', '/api/folders', { path }), inverse: (body) => removeMade(textOf(body, 'path'), 'directory') }]),
    upload: (files) =>
      run(
        'upload',
        files.map(({ path, content }) => ({
          path,
          size: content.size,
          send: (onProgress) => upload(`/api/files/content?path=${encodeURIComponent(path)}`, content, onProgress),
          inverse: (body) => removeMade(textOf(body, 'path'), 'file'),
        })),
      ),
    copy: (items) =>
      run(
        'copy',
        items.map(({ from, to }) => ({ path: from, to, send: () => call('POST', '/api/files/copy', { from, to }), inverse: (body) => removeMade(textOf(body, 'to'), textOf(body, 'kind')) })),
      ),
    move: (items) => run('move', items.map(moveJob)),
    remove: (items) => run('remove', items.map(removeJob)),
    undo: () => run('undo', undoJobs),
    async group(work) {
      if (grouped !== null) return work();
      grouped = [];
      try {
        return await work();
      } finally {
        grouped = null;
      }
    },
  };
}
