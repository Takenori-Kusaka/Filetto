import fs from 'node:fs';
import path from 'node:path';
import type { History, OperationVia } from '../history/index.js';
import { SourceNotFoundError, spelledOnDisk } from '../storage/index.js';
import type { SourceRoot } from '../storage/index.js';
import { hasInvalidName, isWithin, makeParents, realLocation } from '../support/paths.js';
import { renameFolder } from '../support/rename-folder.js';
import type { FileKeys } from './file-keys.js';

/**
 * リネームと移動(F-001 基準 13・14・27・28・31)。1 つの操作で、同じディレクトリの中ならリネーム、違えば移動として記録する。
 * 実体は rename で動かし、複製しない。変更後のパスに何かが在れば動かさない。
 */

export type MoveErrorCode = 'not-found' | 'not-a-file' | 'not-a-directory' | 'into-itself' | 'invalid-name' | 'conflict' | 'failed';

export class MoveError extends Error {
  readonly code: MoveErrorCode;
  /** code が 'conflict' のとき、変更後のパス */
  readonly path?: string;

  constructor(code: MoveErrorCode, message: string, target?: string) {
    super(message);
    this.name = 'MoveError';
    this.code = code;
    if (target !== undefined) this.path = target;
  }
}

export interface MoveResult {
  readonly kind: 'rename' | 'move';
  readonly from: string;
  readonly to: string;
}

export interface FileMover {
  move(from: string, to: string, options: { via: OperationVia }): Promise<MoveResult>;
  /** フォルダーを、中の項目ごと動かす。中のファイルの識別子は、新しいパスへ引き継ぐ */
  moveFolder(from: string, to: string, options: { via: OperationVia }): Promise<MoveResult>;
}

function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split('\n')[0] ?? '').slice(0, 200);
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

export function openFileMover(options: { source: SourceRoot; history: History; fileKeys?: FileKeys }): FileMover {
  const { source, history, fileKeys } = options;
  const rootPath = source.rootPath;
  const absolute = (relative: string): string => path.join(rootPath, ...relative.split('/'));

  return Object.freeze({
    async move(fromInput: string, toInput: string, moveOptions: { via: OperationVia }): Promise<MoveResult> {
      // 検査を先に行う。どちらかが外を指すパスなら、ディスクに触れない(基準 31)
      const from = source.resolve(fromInput);
      let to = source.resolve(toInput);
      if (from === '') throw new MoveError('not-a-file', '原本ディレクトリそのものは動かせません');
      try {
        const entry = await source.stat(from);
        if (entry.kind !== 'file') throw new MoveError('not-a-file', 'ファイルだけを動かせます');
      } catch (error) {
        if (error instanceof SourceNotFoundError) throw new MoveError('not-found', '指されたファイルがありません');
        throw error;
      }
      const fromPath = absolute(from);
      if (!fs.lstatSync(fromPath).isFile()) throw new MoveError('not-a-file', 'ファイルだけを動かせます');
      const toPath = absolute(to);
      // 変更後のパスに何かが在れば動かさない(基準 28)。同じパスへの移動も、ここで止まる
      if (to === '' || isPresent(toPath)) {
        throw new MoveError('conflict', '変更後のパスに同じ名前のファイルまたはディレクトリがあります', to);
      }
      // 新しく付ける名前だけを見る。Filetto の外で付いた使えない名前のファイルも、そのままの名前で動かせるようにする
      const isNew = (folder: string): boolean => folder !== '.' && !isPresent(absolute(folder));
      const folder = path.posix.dirname(to);
      const keepsName = path.posix.basename(to) === path.posix.basename(from);
      if ((!keepsName && hasInvalidName(path.posix.basename(to))) || (isNew(folder) && hasInvalidName(folder))) {
        throw new MoveError('invalid-name', '使えない文字か名前が含まれています');
      }
      try {
        const parent = path.dirname(toPath);
        fs.mkdirSync(parent, { recursive: true });
        if (!isWithin(fs.realpathSync.native(parent), rootPath)) throw new Error('変更後のパスが原本ディレクトリの外を指しています');
        fs.renameSync(fromPath, toPath);
        // 既に在るフォルダを違う表記で指されても、次の走査が見つける表記で記録する
        to = spelledOnDisk(rootPath, to);
      } catch (error) {
        throw new MoveError('failed', `動かせません: ${reasonOf(error)}`);
      }
      const kind = path.posix.dirname(from) === path.posix.dirname(to) ? 'rename' : 'move';
      const record = (): void => {
        const moved = fileKeys?.release(from);
        // 動かす先に、もう無いファイルの対応が残っていることが在る(一覧が、削除と前後して割り当てたなど)
        fileKeys?.release(to);
        if (moved !== undefined) fileKeys?.bind(to, moved);
        history.record({ kind, pathBefore: from, pathAfter: to, via: moveOptions.via });
      };
      try {
        if (fileKeys === undefined) record();
        else fileKeys.together(record);
      } catch (error) {
        // 記録できなければ、実体を戻す。識別子の対応は、まとめ書きの取り消しで元に戻る
        try {
          fs.renameSync(toPath, fromPath);
        } catch {
          // 戻せなかった実体は変更後のパスに残る(内容は失われない)
        }
        throw new MoveError('failed', `操作を記録できません: ${reasonOf(error)}`);
      }
      return { kind, from, to };
    },

    async moveFolder(fromInput: string, toInput: string, moveOptions: { via: OperationVia }): Promise<MoveResult> {
      const from = source.resolve(fromInput);
      let to = source.resolve(toInput);
      const notFolder = (): MoveError => new MoveError('not-a-directory', 'フォルダーではありません');
      if (from === '') throw notFolder();
      const fromPath = absolute(from);
      try {
        await source.stat(from);
      } catch (error) {
        if (error instanceof SourceNotFoundError) throw new MoveError('not-found', '指されたフォルダーがありません');
        throw error;
      }
      if (!fs.lstatSync(fromPath).isDirectory()) throw notFolder();
      if (hasInvalidName(to)) throw new MoveError('invalid-name', '使えない文字か名前が含まれています');
      const toPath = absolute(to);
      // 大文字と小文字の違いやリンクで抜けないように、実際の場所で比べる。表記だけを変える名前の変更は通す
      const respelled = from !== to && from.toLowerCase() === to.toLowerCase() && realLocation(fromPath) === realLocation(toPath);
      if (!respelled && isWithin(realLocation(toPath), realLocation(fromPath))) throw new MoveError('into-itself', 'フォルダーを、そのフォルダー自身やその中へは動かせません');
      if (!respelled && (to === '' || isPresent(toPath))) throw new MoveError('conflict', '変更後のパスに同じ名前のファイルまたはフォルダーがあります', to);
      let removeParents = (): void => undefined;
      try {
        // 作る前に確かめる。リンクを通って、原本ディレクトリの外にフォルダーを作らないため
        if (!isWithin(realLocation(path.dirname(toPath)), rootPath)) throw new Error('変更後のパスが原本ディレクトリの外を指しています');
        removeParents = makeParents(toPath);
        await renameFolder(fromPath, toPath, () => respelled || !isPresent(toPath));
      } catch (error) {
        removeParents();
        throw new MoveError('failed', `動かせません: ${reasonOf(error)}`);
      }
      const kind = path.posix.dirname(from) === path.posix.dirname(to) ? 'rename' : 'move';
      const moved = fileKeys?.under(from) ?? [];
      const rebind = (start: string, end: string): void => {
        for (const { path: before } of moved) fileKeys?.release(start + before.slice(from.length));
        for (const { path: before, fileKey } of moved) fileKeys?.bind(end + before.slice(from.length), fileKey);
      };
      try {
        to = spelledOnDisk(rootPath, to);
        const record = (): void => {
          // 前に Filetto の外で消えたファイルの対応が、動かす先に残っていることが在る。いまは何も無い場所なので外す
          for (const stale of fileKeys?.under(to) ?? []) fileKeys?.release(stale.path);
          rebind(from, to);
          history.record({ kind, pathBefore: from, pathAfter: to, via: moveOptions.via });
        };
        if (fileKeys === undefined) record();
        else fileKeys.together(record);
      } catch (error) {
        try {
          fs.renameSync(toPath, fromPath);
          removeParents();
        } catch {
          // 戻せなかった実体は変更後のパスに残る(内容は失われない)
        }
        throw new MoveError('failed', `操作を記録できません: ${reasonOf(error)}`);
      }
      return { kind, from, to };
    },
  });
}
