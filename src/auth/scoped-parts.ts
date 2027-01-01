/**
 * 範囲の外のものを「無い」ことにする層(F-003 基準 25・26・55・56、ADR-0011 決定4)。
 * 部品と同じ形で包むので、REST と MCP の経路は、範囲が在ることを知らずに使う。
 * 範囲の外を指されたら、部品が「無い」ときに投げるものと同じ誤りを投げる。
 */
import { CreateError, MoveError } from '../files/index.js';
import type { FileCreator, FileKeys, FileMover } from '../files/index.js';
import { DEFAULT_HISTORY_LIMIT } from '../history/index.js';
import type { History, OperationRecord } from '../history/index.js';
import type { Ingestion } from '../ingest/index.js';
import { passesLink, SourceNotFoundError } from '../storage/index.js';
import type { SourceRoot } from '../storage/index.js';
import { TrashError } from '../trash/index.js';
import type { Trash } from '../trash/index.js';
import type { Scope } from './scope.js';

/** 範囲を掛ける部品。経路へ渡るもののうち、ファイルの名前か中身に触れるものの全部 */
export interface GuardedParts {
  readonly source: SourceRoot;
  readonly fileKeys?: FileKeys;
  readonly trash?: Trash;
  readonly mover?: FileMover;
  readonly creator?: FileCreator;
  readonly history?: History;
  readonly ingestion?: Pick<Ingestion, 'search' | 'preparing' | 'unprocessed' | 'readiness' | 'document'>;
}

/** onRefused は、範囲の外を指されたときに呼ぶ(一覧から除いただけのときは呼ばない) */
export function scopeParts(parts: GuardedParts, scope: Scope, onRefused: () => void): GuardedParts {
  const { source, fileKeys, trash, mover, creator, history, ingestion } = parts;
  const { allows, leadsTo } = scope;

  /** 範囲の中のリンクを通って、範囲の外の実体を指しうるパスか */
  const linked = (path: string): boolean => passesLink(source.rootPath, path);
  /** 前の起動で記録した一覧と対応には、リンクを通るパスが残っていることが在る */
  const reachable = (path: string): boolean => allows(path) && !linked(path);

  /** 範囲の外なら誤りを投げる。整えたパスを返す。原本ディレクトリの外を指すパスは、いつもどおり OutsideRootError */
  const inside = (requested: string, missing: () => Error): string => {
    const path = source.resolve(requested);
    if (reachable(path)) return path;
    onRefused();
    throw missing();
  };

  const scopedSource: SourceRoot = Object.freeze({
    rootPath: source.rootPath,
    resolve: (path: string) => source.resolve(path),
    async list(requested: string) {
      const path = source.resolve(requested);
      if (allows(path)) return source.list(path);
      if (!leadsTo(path)) {
        onRefused();
        throw new SourceNotFoundError(requested);
      }
      return (await source.list(path))
        .filter((entry) => entry.kind === 'directory' && (allows(entry.path) || leadsTo(entry.path)))
        // 途中のフォルダは名前だけを見せる。更新の時刻は、中の見せないものが動いた時刻を表すので出さない
        .map((entry) => (allows(entry.path) ? entry : { ...entry, modifiedAt: new Date(0).toISOString() }));
    },
    stat: async (requested: string) => source.stat(inside(requested, () => new SourceNotFoundError(requested))),
    openRead: async (requested: string) => source.openRead(inside(requested, () => new SourceNotFoundError(requested))),
  });

  /** 範囲の外のパスを、無かったことにする */
  const known = (path: string | undefined): string | undefined => {
    if (path === undefined || reachable(path)) return path;
    onRefused();
    return undefined;
  };

  const movable = (from: string, to: string): [string, string] => {
    const missing = (): Error => new MoveError('not-found', '指されたファイルまたはフォルダーがありません');
    // 原本ディレクトリの外を指す誤りは、範囲より先に返す(元のファイルが無いときと同じ順にする)
    source.resolve(from);
    source.resolve(to);
    return [inside(from, missing), inside(to, missing)];
  };
  const notCreatable = (): Error => new CreateError('not-found', '指されたファイルまたはフォルダーがありません');

  return Object.freeze({
    source: scopedSource,
    ...(fileKeys === undefined
      ? {}
      : {
          fileKeys: Object.freeze({
            ...fileKeys,
            find: (path: string) => (known(path) === undefined ? undefined : fileKeys.find(path)),
            pathOf: (fileKey: string) => known(fileKeys.pathOf(fileKey)),
          }),
        }),
    ...(trash === undefined
      ? {}
      : {
          trash: Object.freeze({
            async moveToTrash(path: string, ...rest) {
              return trash.moveToTrash(
                inside(path, () => new TrashError('not-found', '指されたファイルがありません')),
                ...rest,
              );
            },
            async moveFolderToTrash(path: string, ...rest) {
              return trash.moveFolderToTrash(
                inside(path, () => new TrashError('not-found', '指されたフォルダーがありません')),
                ...rest,
              );
            },
            list: async () => (await trash.list()).filter((item) => allows(item.originalPath)),
            async restore(id: string, ...rest) {
              const item = (await trash.list()).find((candidate) => candidate.id === id);
              if (item !== undefined) {
                const missing = (): Error => new TrashError('not-found', '指された項目はゴミ箱にありません');
                inside(item.originalPath, missing);
              }
              return trash.restore(id, ...rest);
            },
          } satisfies Trash),
        }),
    ...(mover === undefined
      ? {}
      : {
          mover: Object.freeze({
            move: async (from: string, to: string, ...rest) => mover.move(...movable(from, to), ...rest),
            moveFolder: async (from: string, to: string, ...rest) => mover.moveFolder(...movable(from, to), ...rest),
          } satisfies FileMover),
        }),
    ...(creator === undefined
      ? {}
      : {
          creator: Object.freeze({
            createFolder: async (path: string, ...rest) => creator.createFolder(inside(path, notCreatable), ...rest),
            upload: async (path: string, ...rest) => creator.upload(inside(path, notCreatable), ...rest),
            async copy(from: string, to: string, ...rest) {
              source.resolve(to);
              return creator.copy(inside(from, notCreatable), inside(to, notCreatable), ...rest);
            },
          } satisfies FileCreator),
        }),
    ...(history === undefined
      ? {}
      : {
          history: Object.freeze({
            record: (...input: Parameters<History['record']>) => history.record(...input),
            list({ limit = DEFAULT_HISTORY_LIMIT }: { limit?: number } = {}): readonly OperationRecord[] {
              // 除いた後に limit 件そろうまで、さかのぼる幅を広げる
              for (let reach = limit * 2; ; reach *= 4) {
                const records = history.list({ limit: reach });
                const shown = records.filter((record) => allows(record.pathBefore) && (record.pathAfter === null || allows(record.pathAfter)));
                if (shown.length >= limit || records.length < reach) return shown.slice(0, limit);
              }
            },
          }),
        }),
    ...(ingestion === undefined
      ? {}
      : {
          ingestion: Object.freeze({
            search: Object.freeze({
              async search(query, options) {
                const { hits, ...rest } = await ingestion.search.search(query, { ...options, visible: allows });
                // リンクは候補になったものだけを確かめる(全部のファイルを調べると、検索のたびに時間が掛かる)
                return { ...rest, hits: hits.map((hit) => ({ ...hit, paths: hit.paths.filter((path) => !linked(path)) })).filter((hit) => hit.paths.length > 0) };
              },
            } satisfies Ingestion['search']),
            preparing: () => ingestion.preparing(),
            unprocessed: () => ingestion.unprocessed().filter((file) => reachable(file.path)),
            // 渡されるのは、範囲を絞った一覧に出たパスだけ
            readiness: (paths: readonly string[]) => ingestion.readiness(paths),
            document: (path: string) => (known(path) === undefined ? undefined : ingestion.document(path)),
          }),
        }),
  });
}
