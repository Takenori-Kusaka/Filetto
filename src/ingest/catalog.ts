/**
 * 原本ディレクトリに在るファイルの一覧と、処理待ちの列(F-002 基準3・22・42・45)。
 * 変化は走査で見つける(ファイルの変更の通知は、コンテナへつないだフォルダなどで届かないことがある)。
 * 処理は内容(SHA-256)ごとに 1 回なので、列も内容ごとに持つ。
 */
import { createHash } from 'node:crypto';
import type { FileKeys } from '../files/index.js';
import type { Ledger } from '../ledger/index.js';
import type { SourceEntry, SourceRoot } from '../storage/index.js';

export interface CatalogFile {
  /** 原本ディレクトリからの相対パス。区切りは '/' */
  readonly path: string;
  readonly contentHash: string;
  readonly size: number;
  /** ISO 8601(UTC) */
  readonly modifiedAt: string;
}

export interface ScanReport {
  readonly startedAt: string;
  readonly added: readonly string[];
  readonly updated: readonly string[];
  readonly removed: readonly string[];
  readonly moved: readonly { readonly from: string; readonly to: string }[];
  /** 書き込みの途中かもしれないので、次の走査へ回したもの */
  readonly deferred: readonly string[];
  /** 読めなかったもの(次の走査でやり直す) */
  readonly failed: readonly { readonly path: string; readonly message: string }[];
}

export interface Catalog {
  /** 原本を 1 回走査する。走査の途中に呼ばれたら、その走査の結果を待つ */
  scan(): Promise<ScanReport>;
  /** いま知っているファイル(path の昇順) */
  files(): readonly CatalogFile[];
  /** その内容を持つファイル(path の昇順) */
  filesOf(contentHash: string): readonly CatalogFile[];
  /** 処理待ちの先頭(列へ入った順)。列からは外さない */
  next(): { readonly contentHash: string; readonly file: CatalogFile } | undefined;
  /** その内容の処理が済んだ(成功でも失敗でも) */
  complete(contentHash: string): void;
  /** 処理済みの内容を、列の最後へ戻す。一覧に無い内容なら何もしない。もともと処理待ちなら順番も変えない */
  requeue(contentHash: string): void;
  /** 処理待ちの内容を持つファイルの数 */
  pendingCount(): number;
  isPending(path: string): boolean;
  /** そのパスのファイル。一覧に無ければ undefined */
  find(path: string): CatalogFile | undefined;
  /** 処理待ちのファイルのパス(昇順) */
  pendingPaths(): readonly string[];
  /** 一覧から外して返す(Filetto の中での操作のとき)。無ければ undefined。内容の処理の状態は、次の走査まで残す */
  take(path: string): CatalogFile | undefined;
  /** take と同じことを、フォルダーの中(子孫)の全部に行う。パスの昇順 */
  takeUnder(folder: string): readonly CatalogFile[];
  /** 一覧へ戻す、または移動の後のパスで入れる */
  put(file: CatalogFile): void;
}

export interface CatalogOptions {
  readonly source: SourceRoot;
  readonly ledger: Ledger;
  /** 渡すと、移動を見つけたときに識別子を引き継ぐ */
  readonly fileKeys?: FileKeys;
  readonly clock?: () => Date;
  /** この時間より前に更新されたものだけを読む */
  readonly settleMs?: number;
}

const DEFAULT_SETTLE_MS = 2000;

const SCHEMA: readonly string[] = [
  'CREATE TABLE source_files(path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, size INTEGER NOT NULL, modified_at TEXT NOT NULL)',
  'CREATE INDEX source_files_hash ON source_files(content_hash)',
  // どれかのファイルが持つ内容。done = 0 が処理待ちで、sequence が列の順番
  'CREATE TABLE source_contents(content_hash TEXT PRIMARY KEY, sequence INTEGER NOT NULL, done INTEGER NOT NULL)',
  // 走査の間に、Filetto の操作で一覧から外されたパス。末尾が '/' なら、そのフォルダーの中の全部
  'CREATE TABLE source_taken(path TEXT PRIMARY KEY)',
];

interface Row {
  path: string;
  content_hash: string;
  size: number;
  modified_at: string;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const fileOf = (row: Row): CatalogFile => ({ path: row.path, contentHash: row.content_hash, size: Number(row.size), modifiedAt: row.modified_at });

export async function filesUnder(source: SourceRoot, directory: string): Promise<SourceEntry[]> {
  const found: SourceEntry[] = [];
  for (const entry of await source.list(directory)) {
    if (entry.kind === 'directory') found.push(...(await filesUnder(source, entry.path)));
    else found.push(entry);
  }
  return found;
}

export async function hashOf(source: SourceRoot, target: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of await source.openRead(target)) hash.update(chunk as Uint8Array);
  return hash.digest('hex');
}

/** 内容の 1 対 1 の組だけを移動とみなす。どちらかが 2 件以上なら、どれがどれかを決められない。空のファイルは、内容が同じでも同じものとは言えない */
function matchMoves(removed: readonly CatalogFile[], added: readonly CatalogFile[]): { from: CatalogFile; to: CatalogFile }[] {
  const only = (files: readonly CatalogFile[]): Map<string, CatalogFile | null> => {
    const found = new Map<string, CatalogFile | null>();
    for (const file of files) found.set(file.contentHash, found.has(file.contentHash) ? null : file);
    return found;
  };
  const arrivals = only(added);
  return [...only(removed)].flatMap(([contentHash, from]) => {
    const to = arrivals.get(contentHash);
    return from !== null && from.size > 0 && to !== null && to !== undefined ? [{ from, to }] : [];
  });
}

/** 表記のゆれ(区切りの \\、先頭の ./、重なった区切り)をそろえる */
const normalize = (target: string): string =>
  target
    .split(/[\\/]+/)
    .filter((part) => part !== '' && part !== '.')
    .join('/');

export function openCatalog(options: CatalogOptions): Catalog {
  const { source, ledger, fileKeys } = options;
  const clock = options.clock ?? (() => new Date());
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  ledger.migrate('catalog', SCHEMA);

  const files = (): CatalogFile[] =>
    ledger
      .all<Row>('SELECT * FROM source_files')
      .map(fileOf)
      .sort((a, b) => byText(a.path, b.path));
  const filesOf = (contentHash: string): CatalogFile[] =>
    ledger
      .all<Row>('SELECT * FROM source_files WHERE content_hash = ?', contentHash)
      .map(fileOf)
      .sort((a, b) => byText(a.path, b.path));

  const insert = (file: CatalogFile): void => {
    ledger.run(
      `INSERT INTO source_files(path, content_hash, size, modified_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET content_hash = excluded.content_hash, size = excluded.size, modified_at = excluded.modified_at`,
      file.path,
      file.contentHash,
      file.size,
      file.modifiedAt,
    );
    ledger.run(
      'INSERT OR IGNORE INTO source_contents(content_hash, sequence, done) VALUES(?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM source_contents), 0)',
      file.contentHash,
    );
  };

  /** 台帳へ書き込む。先に列を整えるので、途中で落ちても次の走査でやり直せる */
  const store = (changed: readonly CatalogFile[], gone: readonly string[], moves: readonly { from: CatalogFile; to: CatalogFile }[]): void => {
    ledger.transaction(() => {
      for (const target of gone) ledger.run('DELETE FROM source_files WHERE path = ?', target);
      // 走査の間に外されたものは、走査が先に読んだ古い様子で戻さない(ほかのプロセスの操作も在るので、台帳に置く)
      const taken = ledger.all<{ path: string }>('SELECT path FROM source_taken').map((row) => row.path);
      const wasTaken = (target: string): boolean => taken.some((path) => target === path || (path.endsWith('/') && target.startsWith(path)));
      for (const file of changed) if (!wasTaken(file.path)) insert(file);
      // どのファイルも持たなくなった内容は、処理済みの印ごと忘れる(派生物も消されるので、また現れたら処理し直す)
      ledger.run('DELETE FROM source_contents WHERE content_hash NOT IN (SELECT content_hash FROM source_files)');
    });
    if (fileKeys === undefined) return;
    for (const { from, to } of moves) {
      // Filetto の中での移動なら、識別子はもう新しいパスに在る
      if (fileKeys.find(from.path) === undefined) continue;
      const key = fileKeys.release(from.path);
      // 走査より先に一覧(GET /api/files)が、新しいパスへ割り当てていることが在る。バージョンの在る前の識別子を継ぐ
      fileKeys.release(to.path);
      if (key !== undefined) fileKeys.bind(to.path, key);
    }
  };

  const scanOnce = async (): Promise<ScanReport> => {
    const startedAt = clock();
    ledger.run('DELETE FROM source_taken');
    const known = new Map(files().map((file) => [file.path, file]));
    const present = (await filesUnder(source, '')).sort((a, b) => byText(a.path, b.path));
    const deferred: string[] = [];
    const failed: { path: string; message: string }[] = [];
    const arrivals: CatalogFile[] = [];
    const updated: string[] = [];
    /** 更新時刻だけが変わったもの(報告には入れず、次から読まないように覚える) */
    const changed: CatalogFile[] = [];

    for (const entry of present) {
      const before = known.get(entry.path);
      if (before !== undefined && before.size === entry.size && before.modifiedAt === entry.modifiedAt) continue;
      const age = startedAt.getTime() - Date.parse(entry.modifiedAt);
      if (age >= 0 && age <= settleMs) {
        deferred.push(entry.path);
        continue;
      }
      let file: CatalogFile;
      try {
        const contentHash = await hashOf(source, entry.path);
        const after = await source.stat(entry.path);
        if (after.size !== entry.size || after.modifiedAt !== entry.modifiedAt) {
          deferred.push(entry.path);
          continue;
        }
        file = { path: entry.path, contentHash, size: entry.size, modifiedAt: entry.modifiedAt };
      } catch (error) {
        failed.push({ path: entry.path, message: error instanceof Error ? error.message : String(error) });
        continue;
      }
      changed.push(file);
      if (before === undefined) arrivals.push(file);
      else if (before.contentHash !== file.contentHash) updated.push(file.path);
    }

    const presentPaths = new Set(present.map((entry) => entry.path));
    // 同じ大きさの新しいファイルが次へ回っている間は、移動の途中かもしれない。消えたと決めずに次の走査まで待つ
    const postponed = new Set([...deferred, ...failed.map((failure) => failure.path)]);
    const undecidedSizes = new Set(present.filter((entry) => postponed.has(entry.path) && !known.has(entry.path)).map((entry) => entry.size));
    const gone = [...known.values()].filter((file) => !presentPaths.has(file.path) && !undecidedSizes.has(file.size));
    const moves = matchMoves(gone, arrivals);
    store(
      changed,
      gone.map((file) => file.path),
      moves,
    );
    const movedFrom = new Set(moves.map((move) => move.from.path));
    const movedTo = new Set(moves.map((move) => move.to.path));
    return {
      startedAt: startedAt.toISOString(),
      added: arrivals.map((file) => file.path).filter((target) => !movedTo.has(target)),
      updated,
      removed: gone.map((file) => file.path).filter((target) => !movedFrom.has(target)),
      moved: moves.map(({ from, to }) => ({ from: from.path, to: to.path })),
      deferred,
      failed,
    };
  };

  let running: Promise<ScanReport> | undefined;
  return Object.freeze({
    files,
    filesOf,
    scan(): Promise<ScanReport> {
      running ??= scanOnce().finally(() => {
        running = undefined;
      });
      return running;
    },
    // 取り出しや削除でファイルの無くなった内容は飛ばす。pendingCount と条件をそろえないと、取り込みが空回りする
    next(): { readonly contentHash: string; readonly file: CatalogFile } | undefined {
      const row = ledger.get<{ content_hash: string }>('SELECT content_hash FROM source_contents JOIN source_files USING(content_hash) WHERE done = 0 ORDER BY sequence LIMIT 1');
      const file = row === undefined ? undefined : filesOf(row.content_hash)[0];
      return row === undefined || file === undefined ? undefined : { contentHash: row.content_hash, file };
    },
    complete(contentHash: string): void {
      ledger.run('UPDATE source_contents SET done = 1 WHERE content_hash = ?', contentHash);
    },
    requeue(contentHash: string): void {
      ledger.run('UPDATE source_contents SET done = 0, sequence = (SELECT MAX(sequence) + 1 FROM source_contents) WHERE content_hash = ? AND done = 1', contentHash);
    },
    pendingCount(): number {
      const row = ledger.get<{ count: number }>('SELECT COUNT(*) AS count FROM source_files JOIN source_contents USING(content_hash) WHERE done = 0');
      return Number(row?.count ?? 0);
    },
    find(target: string): CatalogFile | undefined {
      const row = ledger.get<Row>('SELECT * FROM source_files WHERE path = ?', target);
      return row === undefined ? undefined : fileOf(row);
    },
    pendingPaths(): readonly string[] {
      return ledger
        .all<{ path: string }>('SELECT path FROM source_files JOIN source_contents USING(content_hash) WHERE done = 0')
        .map((row) => row.path)
        .sort(byText);
    },
    take(target: string): CatalogFile | undefined {
      const path = normalize(target);
      return ledger.transaction(() => {
        ledger.run('INSERT OR IGNORE INTO source_taken(path) VALUES(?)', path);
        const row = ledger.get<Row>('SELECT * FROM source_files WHERE path = ?', path);
        ledger.run('DELETE FROM source_files WHERE path = ?', path);
        return row === undefined ? undefined : fileOf(row);
      });
    },
    takeUnder(folder: string): readonly CatalogFile[] {
      const prefix = `${normalize(folder)}/`;
      return ledger.transaction(() => {
        const rows = ledger.all<Row>('SELECT * FROM source_files WHERE substr(path, 1, length(?)) = ? ORDER BY path', prefix, prefix);
        // 走査が見つけた後の、一覧にまだ無いファイルも戻させないように、フォルダーごと覚える
        ledger.run('INSERT OR IGNORE INTO source_taken(path) VALUES(?)', prefix);
        for (const row of rows) ledger.run('DELETE FROM source_files WHERE path = ?', row.path);
        return rows.map(fileOf);
      });
    },
    put(file: CatalogFile): void {
      ledger.transaction(() => insert(file));
    },
    isPending(target: string): boolean {
      return ledger.get('SELECT 1 FROM source_files JOIN source_contents USING(content_hash) WHERE done = 0 AND path = ?', target) !== undefined;
    },
  });
}
