import fs from 'node:fs';
import path from 'node:path';
import type { History, OperationVia } from '../history/index.js';
import { SourceNotFoundError } from '../storage/index.js';
import type { SourceRoot } from '../storage/index.js';
import type { FileKeys } from './file-keys.js';

/**
 * リネームと移動(F-001 基準 13・14・27・28・31)。1 つの操作で、同じディレクトリの中ならリネーム、違えば移動として記録する。
 * 実体は rename で動かし、複製しない。変更後のパスに何かが在れば動かさない。
 */

export type MoveErrorCode = 'not-found' | 'not-a-file' | 'conflict' | 'failed';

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

function isWithin(inner: string, outer: string): boolean {
  const relative = path.relative(outer, inner);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function openFileMover(options: { source: SourceRoot; history: History; fileKeys?: FileKeys }): FileMover {
  const { source, history, fileKeys } = options;
  const rootPath = source.rootPath;
  const absolute = (relative: string): string => path.join(rootPath, ...relative.split('/'));

  return Object.freeze({
    async move(fromInput: string, toInput: string, moveOptions: { via: OperationVia }): Promise<MoveResult> {
      // 検査を先に行う。どちらかが外を指すパスなら、ディスクに触れない(基準 31)
      const from = source.resolve(fromInput);
      const to = source.resolve(toInput);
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
      try {
        const parent = path.dirname(toPath);
        fs.mkdirSync(parent, { recursive: true });
        if (!isWithin(fs.realpathSync.native(parent), rootPath)) throw new Error('変更後のパスが原本ディレクトリの外を指しています');
        fs.renameSync(fromPath, toPath);
      } catch (error) {
        throw new MoveError('failed', `動かせません: ${reasonOf(error)}`);
      }
      const kind = path.posix.dirname(from) === path.posix.dirname(to) ? 'rename' : 'move';
      let moved: string | undefined;
      try {
        moved = fileKeys?.release(from);
        if (moved !== undefined) fileKeys?.bind(to, moved);
        history.record({ kind, pathBefore: from, pathAfter: to, via: moveOptions.via });
      } catch (error) {
        // 記録できなければ、実体と識別子の対応を戻す(記録の無い移動を残さない)
        try {
          if (moved !== undefined) {
            fileKeys?.release(to);
            fileKeys?.bind(from, moved);
          }
        } catch {
          // 台帳を使えない間は戻せない
        }
        try {
          fs.renameSync(toPath, fromPath);
        } catch {
          // 戻せなかった実体は変更後のパスに残る(内容は失われない)
        }
        throw new MoveError('failed', `操作を記録できません: ${reasonOf(error)}`);
      }
      return { kind, from, to };
    },
  });
}
