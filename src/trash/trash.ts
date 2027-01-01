import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Retention } from '../config/retention.js';
import type { FileKeys } from '../files/index.js';
import type { History, OperationVia } from '../history/index.js';
import type { Ledger } from '../ledger/index.js';
import { SourceNotFoundError } from '../storage/index.js';
import type { SourceRoot } from '../storage/index.js';
import { isWithin, makeParents } from '../support/paths.js';
import { renameFolder } from '../support/rename-folder.js';
import type { VersionStore } from '../version/index.js';

/**
 * ゴミ箱(F-001 基準 2・27)。削除は、ファイルを原本ディレクトリの外のゴミ箱のディレクトリへ移動し、項目を台帳へ記録する。
 *
 * - 移動は rename だけで行う。実体を複製しない(F-001 の非機能の要求)。そのため、ゴミ箱は原本ディレクトリと同じボリュームに置く
 * - ファイルの内容を消す操作(物理削除)は、ここに置かない(基準 4)
 * - 原本ディレクトリを書き換えるのはこの層だけで、原本のアクセス層(src/storage)は読み取りだけのまま保つ
 */

export type TrashErrorCode = 'not-found' | 'not-a-file' | 'not-a-directory' | 'invalid-location' | 'conflict' | 'failed';

export class TrashError extends Error {
  readonly code: TrashErrorCode;
  /** code が 'conflict' のとき、復元先のパス(原本ディレクトリからの相対パス) */
  readonly path?: string;

  constructor(code: TrashErrorCode, message: string, path?: string) {
    super(message);
    this.name = 'TrashError';
    this.code = code;
    if (path !== undefined) this.path = path;
  }
}

export interface TrashItem {
  readonly id: string;
  /** 削除前のパス(原本ディレクトリからの相対パス。区切りは '/') */
  readonly originalPath: string;
  readonly deletedAt: string;
  /** フォルダーは、中のファイルの大きさの合計 */
  readonly size: number;
  /** フォルダーの項目だけが持つ */
  readonly kind?: 'directory';
}

export interface Trash {
  /** ファイルをゴミ箱へ移動し、台帳へ記録する */
  moveToTrash(relativePath: string, options?: { via?: OperationVia }): Promise<TrashItem>;
  /** フォルダーを、中の項目ごと 1 つの項目としてゴミ箱へ移動し、台帳へ記録する */
  moveFolderToTrash(relativePath: string, options?: { via?: OperationVia }): Promise<TrashItem>;
  /** ゴミ箱の項目。削除の古い順 */
  list(): Promise<readonly TrashItem[]>;
  /** ゴミ箱の項目を、削除前のパスへ戻す。戻した項目を返す。復元先に何かが在れば TrashError(conflict)で、上書きしない */
  restore(id: string, options?: { via?: OperationVia }): Promise<TrashItem>;
}

interface TrashRow {
  id: string;
  original_path: string;
  deleted_at: string;
  size: number;
  file_key: string | null;
  kind: 'file' | 'directory';
}

const SCHEMA: readonly string[] = [
  `CREATE TABLE trash_items(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    original_path TEXT NOT NULL, deleted_at TEXT NOT NULL, size INTEGER NOT NULL)`,
  // そのファイルの fileKey(バージョンの保管の識別子)。保持期間の経過後に、バージョンも消すため
  'ALTER TABLE trash_items ADD COLUMN file_key TEXT',
  "ALTER TABLE trash_items ADD COLUMN kind TEXT NOT NULL DEFAULT 'file'",
  // フォルダーの項目の、中のファイルの fileKey。path はそのフォルダーからの相対パス
  'CREATE TABLE trash_folder_files(id TEXT NOT NULL, path TEXT NOT NULL, file_key TEXT NOT NULL, PRIMARY KEY(id, path))',
];

const COLUMNS = 'id, original_path, deleted_at, size, file_key, kind';
const DAY_MS = 24 * 60 * 60 * 1000;

function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split('\n')[0] ?? '').slice(0, 200);
}

/** まだ無いパスも含めて、リンクを解いた絶対パスにする(在る祖先までを realpath し、残りをつなぐ) */
function realish(target: string): string {
  const rest: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...rest);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}


/** リンクの先が無くても、名前が在れば true */
function isPresent(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

/** フォルダーの中のファイルの大きさの合計。リンクの先は数えない */
function sizeUnder(folder: string): number {
  return fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .reduce((sum, entry) => sum + (entry.isFile() ? fs.lstatSync(path.join(entry.parentPath, entry.name)).size : 0), 0);
}

const folderFiles = (ledger: Ledger, id: string): { path: string; file_key: string }[] =>
  ledger.all<{ path: string; file_key: string }>('SELECT path, file_key FROM trash_folder_files WHERE id = ? ORDER BY path', id);

function toItem(row: TrashRow): TrashItem {
  return { id: row.id, originalPath: row.original_path, deletedAt: row.deleted_at, size: row.size, ...(row.kind === 'directory' ? { kind: row.kind } : {}) };
}

/** ゴミ箱を開く(ディレクトリが無ければ作る)。置き場が原本ディレクトリと重なるときは TrashError(invalid-location) */
export async function openTrash(options: {
  source: SourceRoot;
  trashPath: string;
  ledger: Ledger;
  clock?: () => Date;
  /** 渡すと、削除でパスの対応を外して項目へ引き継ぎ、復元で結び直す */
  fileKeys?: FileKeys;
  /** 渡すと、削除と復元を操作履歴へ記録する(監査ログ) */
  history?: History;
}): Promise<Trash> {
  const { source, ledger, fileKeys, history } = options;
  const clock = options.clock ?? (() => new Date());
  const rootPath = source.rootPath;
  // 作る前に確かめる。原本ディレクトリの中にディレクトリを作らないため
  const trashDir = realish(options.trashPath);
  if (isWithin(trashDir, rootPath) || isWithin(rootPath, trashDir)) {
    throw new TrashError('invalid-location', 'ゴミ箱は、原本ディレクトリと重ならない場所に置いてください');
  }
  try {
    fs.mkdirSync(trashDir, { recursive: true });
  } catch (error) {
    throw new TrashError('failed', `ゴミ箱のディレクトリを作れません: ${reasonOf(error)}`);
  }
  ledger.migrate('trash', SCHEMA);

  return Object.freeze({
    async moveToTrash(relativePath: string, operation: { via?: OperationVia } = {}): Promise<TrashItem> {
      // 検査を先に行う。外を指すパスでは、ディスクに触れない(基準 31)
      const originalPath = source.resolve(relativePath);
      if (originalPath === '') throw new TrashError('not-a-file', '原本ディレクトリそのものは削除できません');
      let size: number;
      try {
        const entry = await source.stat(originalPath);
        if (entry.kind !== 'file') throw new TrashError('not-a-file', 'ファイルだけを削除できます');
        size = entry.size;
      } catch (error) {
        if (error instanceof SourceNotFoundError) throw new TrashError('not-found', '指されたファイルがありません');
        throw error;
      }
      const from = path.join(rootPath, ...originalPath.split('/'));
      // リンクは移動しない(移動すると、リンクだけがゴミ箱へ入り、指す先が原本に残る)
      if (!fs.lstatSync(from).isFile()) throw new TrashError('not-a-file', 'ファイルだけを削除できます');

      const item: TrashItem = { id: randomUUID(), originalPath, deletedAt: clock().toISOString(), size };
      const to = path.join(trashDir, item.id);
      try {
        fs.renameSync(from, to);
      } catch (error) {
        // 別のボリュームへは rename できない。実体を複製しないため、複写へは切り替えない
        throw new TrashError('failed', `ゴミ箱へ移動できません(ゴミ箱は原本ディレクトリと同じボリュームに置く): ${reasonOf(error)}`);
      }
      try {
        ledger.transaction(() => {
          const fileKey = fileKeys?.release(originalPath) ?? null;
          ledger.run(
            'INSERT INTO trash_items(id, original_path, deleted_at, size, file_key) VALUES(?, ?, ?, ?, ?)',
            item.id,
            item.originalPath,
            item.deletedAt,
            item.size,
            fileKey,
          );
          history?.record({ kind: 'delete', pathBefore: originalPath, pathAfter: null, via: operation.via ?? 'rest' });
        });
      } catch (error) {
        // 記録できなければ、移動を戻す(記録の無い実体をゴミ箱に残さない)
        try {
          fs.renameSync(to, from);
        } catch {
          // 戻せなかった実体はゴミ箱に残る(内容は失われない)
        }
        throw new TrashError('failed', `削除を記録できません: ${reasonOf(error)}`);
      }
      return item;
    },

    async moveFolderToTrash(relativePath: string, operation: { via?: OperationVia } = {}): Promise<TrashItem> {
      const originalPath = source.resolve(relativePath);
      const notFolder = (): TrashError => new TrashError('not-a-directory', 'フォルダーではありません');
      if (originalPath === '') throw notFolder();
      try {
        await source.stat(originalPath);
      } catch (error) {
        if (error instanceof SourceNotFoundError) throw new TrashError('not-found', '指されたフォルダーがありません');
        throw error;
      }
      const from = path.join(rootPath, ...originalPath.split('/'));
      if (!fs.lstatSync(from).isDirectory()) throw notFolder();
      const id = randomUUID();
      const to = path.join(trashDir, id);
      let item: TrashItem;
      try {
        item = { id, originalPath, deletedAt: clock().toISOString(), size: sizeUnder(from), kind: 'directory' };
        await renameFolder(from, to, () => !isPresent(to));
      } catch (error) {
        throw new TrashError('failed', `ゴミ箱へ移動できません(ゴミ箱は原本ディレクトリと同じボリュームに置く): ${reasonOf(error)}`);
      }
      try {
        ledger.transaction(() => {
          ledger.run('INSERT INTO trash_items(id, original_path, deleted_at, size, kind) VALUES(?, ?, ?, ?, ?)', id, originalPath, item.deletedAt, item.size, 'directory');
          for (const file of fileKeys?.under(originalPath) ?? []) {
            fileKeys?.release(file.path);
            ledger.run('INSERT INTO trash_folder_files(id, path, file_key) VALUES(?, ?, ?)', id, file.path.slice(originalPath.length + 1), file.fileKey);
          }
          history?.record({ kind: 'delete', pathBefore: originalPath, pathAfter: null, via: operation.via ?? 'rest' });
        });
      } catch (error) {
        // 記録できなければ、移動を戻す(記録の無い実体をゴミ箱に残さない)
        try {
          fs.renameSync(to, from);
        } catch {
          // 戻せなかった実体はゴミ箱に残る(内容は失われない)
        }
        throw new TrashError('failed', `削除を記録できません: ${reasonOf(error)}`);
      }
      return item;
    },

    async list(): Promise<readonly TrashItem[]> {
      return ledger.all<TrashRow>(`SELECT ${COLUMNS} FROM trash_items ORDER BY seq`).map(toItem);
    },

    async restore(id: string, operation: { via?: OperationVia } = {}): Promise<TrashItem> {
      // 台帳に在る id だけを扱う。id をそのままパスに使うのは、台帳で確かめた後(ゴミ箱の外のファイルを動かさない)
      const row = ledger.get<TrashRow>(`SELECT ${COLUMNS} FROM trash_items WHERE id = ?`, id);
      if (row === undefined) throw new TrashError('not-found', '指された項目はゴミ箱にありません');
      const item = toItem(row);
      const from = path.join(trashDir, item.id);
      const to = path.join(rootPath, ...item.originalPath.split('/'));
      // 復元先に何かが在れば戻さない(基準 6)。リンクも「在る」と数える
      if (isPresent(to)) {
        throw new TrashError('conflict', '復元先に同じ名前のファイルまたはディレクトリがあります', item.originalPath);
      }
      let removeParents = (): void => undefined;
      try {
        removeParents = makeParents(to);
        // 親がリンクで原本ディレクトリの外へ出ていたら戻さない
        if (!isWithin(fs.realpathSync.native(path.dirname(to)), rootPath)) throw new Error('復元先が原本ディレクトリの外を指しています');
        await renameFolder(from, to, () => !isPresent(to));
      } catch (error) {
        removeParents();
        throw new TrashError('failed', `復元できません: ${reasonOf(error)}`);
      }
      try {
        ledger.transaction(() => {
          const inside = folderFiles(ledger, item.id);
          ledger.run('DELETE FROM trash_items WHERE id = ?', item.id);
          ledger.run('DELETE FROM trash_folder_files WHERE id = ?', item.id);
          // もう無いファイルの対応が、復元先に残っていることが在る。いまは何も無い場所なので外す
          fileKeys?.release(item.originalPath);
          if (row.file_key !== null) fileKeys?.bind(item.originalPath, row.file_key);
          if (row.kind === 'directory') for (const stale of fileKeys?.under(item.originalPath) ?? []) fileKeys?.release(stale.path);
          for (const file of inside) fileKeys?.bind(`${item.originalPath}/${file.path}`, file.file_key);
          history?.record({ kind: 'restore', pathBefore: item.originalPath, pathAfter: item.originalPath, via: operation.via ?? 'rest' });
        });
      } catch (error) {
        // 台帳を更新できなければ、実体をゴミ箱へ戻す(項目とゴミ箱の実体を食い違わせない)
        try {
          fs.renameSync(to, from);
          removeParents();
        } catch {
          // 戻せなかった実体は復元先に残る(内容は失われない)
        }
        throw new TrashError('failed', `復元を記録できません: ${reasonOf(error)}`);
      }
      return item;
    },
  });
}

export interface SweepReport {
  /** 巡回の時刻 */
  readonly at: string;
  /** 消した項目と、消したバージョンの数 */
  readonly purged: readonly { readonly id: string; readonly originalPath: string; readonly versions: number }[];
  /** 消せなかった項目(残っている。次の巡回でやり直す) */
  readonly failed: readonly { readonly id: string; readonly reason: string }[];
}

interface SweepOptions {
  readonly trashPath: string;
  readonly ledger: Ledger;
  readonly versions: VersionStore;
  readonly retention: Retention;
  readonly clock?: () => Date;
}

/**
 * 保持期間を過ぎた項目を 1 回だけ消す(F-001 基準 7)。ファイルの内容を実際に消すのは、ここだけ。
 * 消す順は、保管済みのすべてのバージョン → ゴミ箱内の実体 → 台帳の項目。途中で失敗した項目は残す。
 * REST API にも MCP にも公開しない(基準 4)。原本ディレクトリには触れない。
 */
export async function sweepExpired(options: SweepOptions): Promise<SweepReport> {
  const now = (options.clock ?? (() => new Date()))();
  const purged: { id: string; originalPath: string; versions: number }[] = [];
  const failed: { id: string; reason: string }[] = [];
  const report: SweepReport = { at: now.toISOString(), purged, failed };
  // 無期限の間は消さない(基準 9)
  if (options.retention.kind === 'unlimited') return report;

  const { ledger } = options;
  ledger.migrate('trash', SCHEMA);
  const trashDir = realish(options.trashPath);
  const limit = now.getTime() - options.retention.days * DAY_MS;
  for (const row of ledger.all<TrashRow>(`SELECT ${COLUMNS} FROM trash_items ORDER BY seq`)) {
    const deletedAt = Date.parse(row.deleted_at);
    // 時刻を読めない項目は消さない
    if (!Number.isFinite(deletedAt) || deletedAt > limit) continue;
    try {
      const owned = [...(row.file_key === null ? [] : [row.file_key]), ...folderFiles(ledger, row.id).map((file) => file.file_key)];
      let versions = 0;
      for (const fileKey of owned) versions += await options.versions.deleteAll(fileKey);
      fs.rmSync(path.join(trashDir, row.id), { force: true, recursive: row.kind === 'directory' });
      ledger.transaction(() => {
        ledger.run('DELETE FROM trash_items WHERE id = ?', row.id);
        ledger.run('DELETE FROM trash_folder_files WHERE id = ?', row.id);
      });
      purged.push({ id: row.id, originalPath: row.original_path, versions });
    } catch (error) {
      failed.push({ id: row.id, reason: reasonOf(error) });
    }
  }
  return report;
}

interface Timers {
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const systemTimers: Timers = {
  setInterval: (handler, ms) => globalThis.setInterval(handler, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>),
};

/**
 * 経過した項目を消す巡回を始める。始めた時点で 1 回、その後 intervalMs ごとに sweepExpired を呼ぶ。
 * 間隔は呼ぶ側が設定から渡す(ここに値を持たない)。無期限の間は 1 回も呼ばない。前の巡回が終わっていない間に来た回は飛ばす
 */
export function startRetentionSweep(
  options: SweepOptions & { readonly intervalMs: number; readonly onReport?: (report: SweepReport) => void; readonly timers?: Timers },
): { stop(): void } {
  if (options.retention.kind === 'unlimited') return { stop(): void {} };
  const timers = options.timers ?? systemTimers;
  let running = false;
  const run = (): void => {
    if (running) return;
    running = true;
    sweepExpired(options).then(
      (report) => {
        running = false;
        try {
          options.onReport?.(report);
        } catch {
          // 受け取る側の失敗で巡回を止めない
        }
      },
      () => {
        // 巡回の失敗(台帳を開けないなど)は、次の回でやり直す
        running = false;
      },
    );
  };
  run();
  const handle = timers.setInterval(run, options.intervalMs);
  return {
    stop(): void {
      timers.clearInterval(handle);
    },
  };
}
