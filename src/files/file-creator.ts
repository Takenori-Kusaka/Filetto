import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { History, OperationKind, OperationVia } from '../history/index.js';
import { SourceNotFoundError, spelledOnDisk } from '../storage/index.js';
import type { SourceEntry, SourceRoot } from '../storage/index.js';
import { isWithin, realLocation } from '../support/paths.js';
import type { FileKeys } from './file-keys.js';

/**
 * フォルダーの作成・アップロード・コピー(F-006 基準 1〜6・13)。
 * 内容は原本ディレクトリの外の置き場で作り終えてから、rename で先のパスへ出す。書きかけは一覧にも検索にも現れない。
 */

export type CreateErrorCode = 'not-found' | 'conflict' | 'into-itself' | 'invalid-name' | 'too-large' | 'failed';

export class CreateError extends Error {
  readonly code: CreateErrorCode;
  /** code が 'conflict' のとき、先のパス */
  readonly path?: string;

  constructor(code: CreateErrorCode, message: string, target?: string) {
    super(message);
    this.name = 'CreateError';
    this.code = code;
    if (target !== undefined) this.path = target;
  }
}

export interface FileCreator {
  createFolder(path: string, options: { via: OperationVia }): Promise<{ readonly path: string }>;
  /** expectedSize を渡すと、受け取った大きさと違うときに failed */
  upload(
    path: string,
    content: AsyncIterable<Uint8Array>,
    options: { via: OperationVia; expectedSize?: number },
  ): Promise<{ readonly path: string; readonly size: number; readonly sha256: string }>;
  copy(from: string, to: string, options: { via: OperationVia }): Promise<{ readonly kind: SourceEntry['kind']; readonly from: string; readonly to: string }>;
}

/** Windows で作れないか、別のもの(副ストリーム・装置)を指す名前。置いた文書を別の OS へ移せるように、どの OS でも拒む */
// eslint-disable-next-line no-control-regex
const INVALID_NAME = /[<>:"|?*\u0000-\u001f]|[. ]$|^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

const reasonOf = (error: unknown): string => ((error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '').slice(0, 200);

/** リンクの先が無くても、名前が在れば true */
const isPresent = (target: string): boolean => fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined;

export function openFileCreator(options: {
  source: SourceRoot;
  history: History;
  fileKeys?: FileKeys;
  /** 書きかけの置き場。原本ディレクトリの外で、同じボリューム。中身は開いたときに消す */
  stagingPath: string;
  maxUploadBytes: number;
}): FileCreator {
  const { source, history, fileKeys, maxUploadBytes } = options;
  const { rootPath } = source;
  const stagingPath = path.resolve(options.stagingPath);
  if (isWithin(realLocation(stagingPath), rootPath) || isWithin(rootPath, realLocation(stagingPath))) {
    throw new CreateError('failed', '書きかけの置き場は、原本ディレクトリと重ならない場所に置いてください');
  }
  fs.rmSync(stagingPath, { recursive: true, force: true });
  fs.mkdirSync(stagingPath, { recursive: true });

  const absolute = (relative: string): string => path.join(rootPath, ...relative.split('/'));
  const conflict = (target: string): CreateError => new CreateError('conflict', '先のパスに同じ名前のファイルまたはフォルダーがあります', target);

  /** 先のパスを確かめて返す。ディスクは変えない */
  const destination = (requested: string): string => {
    const to = source.resolve(requested);
    if (to.split('/').some((name) => INVALID_NAME.test(name))) throw new CreateError('invalid-name', '使えない文字か名前が含まれています');
    if (to === '' || isPresent(absolute(to))) throw conflict(to);
    return to;
  };

  /** make が置き場に作ったものを先のパスへ出し、記録する。どこで失敗しても、置き場にも先のパスにも残さない */
  const place = async (requested: string, kind: OperationKind, via: OperationVia, before: string | undefined, make: (staged: string) => Promise<void>): Promise<string> => {
    let to = destination(requested);
    const target = absolute(to);
    const staged = path.join(stagingPath, randomUUID());
    try {
      await make(staged);
      // 作る前に確かめる。リンクを通って、原本ディレクトリの外にフォルダーを作らないため
      if (!isWithin(realLocation(path.dirname(target)), rootPath)) throw new Error('先のパスが原本ディレクトリの外を指しています');
      // rename は既に在るファイルを置き換えるので、直前にもう一度確かめる
      if (isPresent(target)) throw conflict(to);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(staged, target);
    } catch (error) {
      await fsp.rm(staged, { recursive: true, force: true });
      throw error instanceof CreateError ? error : new CreateError('failed', `置けません: ${reasonOf(error)}`);
    }
    try {
      // 既に在るフォルダーを違う表記で指されても、次の走査が見つける表記で記録する
      to = spelledOnDisk(rootPath, to);
      history.record({ kind, pathBefore: before ?? to, pathAfter: to, via });
      return to;
    } catch (error) {
      await fsp.rm(target, { recursive: true, force: true });
      throw new CreateError('failed', `操作を記録できません: ${reasonOf(error)}`);
    }
  };

  return Object.freeze({
    async createFolder(requested: string, { via }: { via: OperationVia }) {
      return { path: await place(requested, 'create-folder', via, undefined, (staged) => fsp.mkdir(staged)) };
    },

    async upload(requested: string, content: AsyncIterable<Uint8Array>, { via, expectedSize }: { via: OperationVia; expectedSize?: number }) {
      const tooLarge = (): CreateError => new CreateError('too-large', `1 つのファイルの上限(${maxUploadBytes} バイト)を超えています`);
      const hash = createHash('sha256');
      let size = 0;
      const to = await place(requested, 'upload', via, undefined, async (staged) => {
        if (expectedSize !== undefined && expectedSize > maxUploadBytes) throw tooLarge();
        await pipeline(
          content,
          async function* (chunks: AsyncIterable<Uint8Array>) {
            for await (const chunk of chunks) {
              size += chunk.byteLength;
              if (size > maxUploadBytes) throw tooLarge();
              hash.update(chunk);
              yield chunk;
            }
          },
          fs.createWriteStream(staged, { flags: 'wx' }),
        );
        if (expectedSize !== undefined && size !== expectedSize) throw new Error('受け取った大きさが、送り手の示した大きさと違います');
      });
      return { path: to, size, sha256: hash.digest('hex') };
    },

    async copy(fromInput: string, toInput: string, { via }: { via: OperationVia }) {
      const from = source.resolve(fromInput);
      const requested = source.resolve(toInput);
      let kind: SourceEntry['kind'];
      try {
        ({ kind } = await source.stat(from));
      } catch (error) {
        if (error instanceof SourceNotFoundError) throw new CreateError('not-found', '指されたファイルまたはフォルダーがありません');
        throw error;
      }
      // 大文字と小文字の違いやリンクで抜けないように、実際の場所で比べる
      if (kind === 'directory' && isWithin(realLocation(absolute(requested)), realLocation(absolute(from)))) {
        throw new CreateError('into-itself', 'フォルダーを、そのフォルダー自身やその中へはコピーできません');
      }
      const to = await place(requested, 'copy', via, from, (staged) =>
        // リンクは写さない(原本ディレクトリの外の内容を取り込まないため)
        fsp.cp(realLocation(absolute(from)), staged, { recursive: true, preserveTimestamps: true, filter: (item) => !fs.lstatSync(item).isSymbolicLink() }),
      );
      if (kind === 'file') fileKeys?.assign(to);
      return { kind, from, to };
    },
  });
}
