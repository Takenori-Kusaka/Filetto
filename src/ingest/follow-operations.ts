/**
 * Filetto の中での削除と移動を、次の走査を待たずに一覧へ反映する(F-003 基準 8)。
 * 操作の間は一覧から外しておく。途中の検索が、空いたパスへ新しい識別子を割り当てないようにするため。
 */
import type { FileMover, MoveResult } from '../files/index.js';
import type { Trash } from '../trash/index.js';
import type { Catalog, CatalogFile } from './catalog.js';

type Entries = Pick<Catalog, 'take' | 'takeUnder' | 'put'>;

/** entries は、取り込みを始めていないか止めた後は undefined を返す */
export function followOperations(options: { readonly trash: Trash; readonly mover: FileMover; readonly entries: () => Entries | undefined }): { trash: Trash; mover: FileMover } {
  const { trash, mover, entries } = options;

  const during = async <T>(target: string, operate: () => Promise<T>, arrivedAt?: (result: T) => string): Promise<T> => {
    const file = entries()?.take(target);
    let settled: CatalogFile | undefined = file;
    try {
      const result = await operate();
      // 操作の間の走査が、動く前のファイルを一覧へ戻していることが在る
      entries()?.take(target);
      settled = file === undefined || arrivedAt === undefined ? undefined : { ...file, path: arrivedAt(result) };
      return result;
    } finally {
      if (settled !== undefined) entries()?.put(settled);
    }
  };

  /** during と同じことを、フォルダーの中の全部に行う */
  const duringFolder = async <T>(folder: string, operate: () => Promise<T>, arrivedAt?: (result: T) => MoveResult): Promise<T> => {
    const files = entries()?.takeUnder(folder) ?? [];
    let settled = files;
    try {
      const result = await operate();
      entries()?.takeUnder(folder);
      const arrived = arrivedAt?.(result);
      settled = arrived === undefined ? [] : files.map((file) => ({ ...file, path: arrived.to + file.path.slice(arrived.from.length) }));
      return result;
    } finally {
      for (const file of settled) entries()?.put(file);
    }
  };

  return {
    trash: Object.freeze({
      ...trash,
      moveToTrash: ((target, ...rest) => during(target, () => trash.moveToTrash(target, ...rest))) as Trash['moveToTrash'],
      moveFolderToTrash: ((target, ...rest) => duringFolder(target, () => trash.moveFolderToTrash(target, ...rest))) as Trash['moveFolderToTrash'],
    }),
    mover: Object.freeze({
      ...mover,
      move: ((from, to, ...rest) =>
        during(
          from,
          () => mover.move(from, to, ...rest),
          (result) => result.to,
        )) as FileMover['move'],
      moveFolder: ((from, to, ...rest) =>
        duringFolder(
          from,
          () => mover.moveFolder(from, to, ...rest),
          (result) => result,
        )) as FileMover['moveFolder'],
    }),
  };
}
