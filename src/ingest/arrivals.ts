/** Filetto の操作で置いたファイルを、次の走査を待たずに一覧へ入れる(F-007 基準 1・2) */
import type { FileCreator, FileMover } from '../files/index.js';
import type { SourceRoot } from '../storage/index.js';
import type { Trash } from '../trash/index.js';
import { filesUnder, hashOf } from './catalog.js';
import type { Catalog } from './catalog.js';

type Entries = Pick<Catalog, 'find' | 'put'>;

/** entries は、取り込みを始めていないか止めた後は undefined を返す */
export function announceArrivals(options: {
  readonly source: SourceRoot;
  readonly creator: FileCreator;
  readonly mover: FileMover;
  readonly trash: Trash;
  readonly entries: () => Entries | undefined;
  readonly onError: (error: unknown) => void;
}): { creator: FileCreator; mover: FileMover; trash: Trash } {
  const { source, creator, mover, trash, entries } = options;

  /** known は、置いたパスから、内容の分かっている SHA-256 を引く。分からなければ読んで計算する */
  const announce = async (target: string, known: (path: string) => string | undefined = () => undefined): Promise<void> => {
    if (entries() === undefined) return;
    try {
      const entry = await source.stat(target);
      for (const { path, size, modifiedAt } of entry.kind === 'file' ? [entry] : await filesUnder(source, entry.path)) {
        // 移動では、知っているファイルはもう入っている。走査していなかったものだけを読む
        const before = entries()?.find(path);
        if (before?.size === size && before.modifiedAt === modifiedAt) continue;
        const contentHash = known(path) ?? (await hashOf(source, path));
        entries()?.put({ path, contentHash, size, modifiedAt });
      }
    } catch (error) {
      // 操作は済んでいる。入れられなかったファイルは、次の走査が拾う
      options.onError(error);
    }
  };

  return {
    creator: Object.freeze({
      ...creator,
      upload: (async (...input) => {
        const placed = await creator.upload(...input);
        await announce(placed.path, () => placed.sha256);
        return placed;
      }) as FileCreator['upload'],
      copy: (async (...input) => {
        const copied = await creator.copy(...input);
        await announce(copied.to);
        return copied;
      }) as FileCreator['copy'],
    }),
    mover: Object.freeze({
      ...mover,
      move: (async (...input) => {
        const moved = await mover.move(...input);
        await announce(moved.to);
        return moved;
      }) as FileMover['move'],
      moveFolder: (async (...input) => {
        const moved = await mover.moveFolder(...input);
        await announce(moved.to);
        return moved;
      }) as FileMover['moveFolder'],
    }),
    trash: Object.freeze({
      ...trash,
      restore: (async (...input) => {
        const item = await trash.restore(...input);
        await announce(item.originalPath);
        return item;
      }) as Trash['restore'],
    }),
  };
}
