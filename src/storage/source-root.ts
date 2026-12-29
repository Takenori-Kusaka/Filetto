/**
 * 原本ディレクトリへのアクセス層(F-001 基準1・31)。
 * 公開するのは読み取りだけで、書き込む操作を持たない。原本ディレクトリの外を指すパスは、ディスクに触れる前に拒む。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { isWithin } from '../support/paths.js';

/** 原本ディレクトリの外を指すパス */
export class OutsideRootError extends Error {
  readonly requestedPath: string;

  constructor(requestedPath: string) {
    super('原本ディレクトリの外を指すパスです');
    this.name = 'OutsideRootError';
    this.requestedPath = requestedPath;
  }
}

/** 原本ディレクトリの中に、指されたものが無い */
export class SourceNotFoundError extends Error {
  readonly requestedPath: string;

  constructor(requestedPath: string) {
    super('指されたファイルまたはディレクトリがありません');
    this.name = 'SourceNotFoundError';
    this.requestedPath = requestedPath;
  }
}

export interface SourceEntry {
  /** 末尾の名前 */
  readonly name: string;
  /** 原本ディレクトリからの相対パス。区切りは '/' */
  readonly path: string;
  readonly kind: 'file' | 'directory';
  /** ファイルはバイト数、ディレクトリは 0 */
  readonly size: number;
  /** ISO 8601(UTC) */
  readonly modifiedAt: string;
}

export interface SourceRoot {
  readonly rootPath: string;
  /** 検査だけを行い、正規化した相対パスを返す(ルートは '')。ファイルの実在は問わない */
  resolve(relativePath: string): string;
  list(relativePath: string): Promise<readonly SourceEntry[]>;
  stat(relativePath: string): Promise<SourceEntry>;
  openRead(relativePath: string): Promise<Readable>;
}

/** 文字列だけで決まる検査。外を指せば OutsideRootError */
function normalize(requested: string): string {
  if (typeof requested !== 'string' || requested.includes('\0')) {
    throw new OutsideRootError(String(requested));
  }
  const unified = requested.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) {
    throw new OutsideRootError(requested);
  }
  const kept: string[] = [];
  for (const segment of unified.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (kept.length === 0) throw new OutsideRootError(requested);
      kept.pop();
      continue;
    }
    kept.push(segment);
  }
  return kept.join('/');
}

function toEntry(normalized: string, fallbackName: string, stats: fs.Stats): SourceEntry {
  const isDirectory = stats.isDirectory();
  return {
    name: normalized === '' ? fallbackName : normalized.slice(normalized.lastIndexOf('/') + 1),
    path: normalized,
    kind: isDirectory ? 'directory' : 'file',
    size: isDirectory ? 0 : stats.size,
    modifiedAt: stats.mtime.toISOString(),
  };
}

/** 原本ディレクトリの中のパスの、途中か末尾にリンク(シンボリックリンク・ジャンクション)が在るか。まだ無い部分は見ない */
export function passesLink(rootPath: string, relativePath: string): boolean {
  let current = rootPath;
  for (const part of normalize(relativePath).split('/')) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** directory の中で、name で届くものの、ディスクに在る名前。リンクはたどらない(指す先の名前ではなく、リンクの名前を返す) */
function entryNameOf(directory: string, name: string): string {
  const names = fs.readdirSync(directory);
  if (names.includes(name)) return name;
  const reached = fs.lstatSync(path.join(directory, name), { bigint: true });
  const same = names.filter((candidate) => fs.lstatSync(path.join(directory, candidate), { bigint: true }).ino === reached.ino);
  // 同じ実体を指すハードリンクが並んでいれば、大文字と小文字だけが違うものを採る
  return same.find((candidate) => candidate.toLowerCase() === name.toLowerCase()) ?? same[0] ?? name;
}

/**
 * ディスクに在る名前の表記にそろえたパス。大文字と小文字を区別しないファイルシステムでは、違う表記でも同じものに届くため。
 * 途中から無ければ、そこから先は渡された表記のまま返す。
 */
export function spelledOnDisk(rootPath: string, normalizedPath: string): string {
  let current = rootPath;
  const spelled: string[] = [];
  for (const name of normalizedPath === '' ? [] : normalizedPath.split('/')) {
    let actual = name;
    try {
      actual = entryNameOf(current, name);
    } catch {
      // 無いものは、渡された表記のまま
    }
    spelled.push(actual);
    current = path.join(current, actual);
  }
  return spelled.join('/');
}

/**
 * rootPath が無い・ディレクトリでないときは SourceNotFoundError。
 * followLinks が false なら、リンクを通るパスは無いものとして扱う(パスで決めた見せる範囲を、リンクで抜けられないようにする)
 */
export async function openSourceRoot(rootPath: string, { followLinks = true }: { readonly followLinks?: boolean } = {}): Promise<SourceRoot> {
  let realRoot: string;
  try {
    realRoot = await fsp.realpath(rootPath);
    if (!(await fsp.stat(realRoot)).isDirectory()) throw new SourceNotFoundError(rootPath);
  } catch {
    throw new SourceNotFoundError(rootPath);
  }
  const rootName = path.basename(realRoot);

  /** リンクをたどった先まで含めて、中にあることを確かめる */
  async function locate(requested: string): Promise<{ normalized: string; real: string; stats: fs.Stats }> {
    const normalized = normalize(requested);
    if (!followLinks && passesLink(realRoot, normalized)) throw new SourceNotFoundError(requested);
    let real: string;
    try {
      real = await fsp.realpath(path.join(realRoot, ...normalized.split('/')));
    } catch {
      throw new SourceNotFoundError(requested);
    }
    if (!isWithin(real, realRoot)) throw new OutsideRootError(requested);
    // 違う表記で届いたものは、無いものとして扱う(一覧・識別子・見せる範囲は、ディスクの表記で引くため)。リンクを通るときだけ、1 段ずつ確かめる
    if (path.relative(realRoot, real).split(path.sep).join('/') !== normalized && spelledOnDisk(realRoot, normalized) !== normalized) {
      throw new SourceNotFoundError(requested);
    }
    let stats: fs.Stats;
    try {
      stats = await fsp.stat(real);
    } catch {
      throw new SourceNotFoundError(requested);
    }
    return { normalized, real, stats };
  }

  return Object.freeze({
    rootPath: realRoot,

    resolve(relativePath: string): string {
      return normalize(relativePath);
    },

    async list(relativePath: string): Promise<readonly SourceEntry[]> {
      const { normalized, real, stats } = await locate(relativePath);
      if (!stats.isDirectory()) throw new SourceNotFoundError(relativePath);
      const names = (await fsp.readdir(real)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const entries: SourceEntry[] = [];
      for (const name of names) {
        const childPath = normalized === '' ? name : `${normalized}/${name}`;
        try {
          // 外へ出るリンクと、切れたリンクは一覧に載せない
          const child = await locate(childPath);
          entries.push(toEntry(childPath, name, child.stats));
        } catch (error) {
          if (!(error instanceof OutsideRootError) && !(error instanceof SourceNotFoundError)) throw error;
        }
      }
      return entries;
    },

    async stat(relativePath: string): Promise<SourceEntry> {
      const { normalized, stats } = await locate(relativePath);
      return toEntry(normalized, rootName, stats);
    },

    async openRead(relativePath: string): Promise<Readable> {
      const { real, stats } = await locate(relativePath);
      if (!stats.isFile()) throw new SourceNotFoundError(relativePath);
      // 先に開く。返したストリームが、後から「ファイルが無い」で失敗しないようにする
      let handle: fsp.FileHandle;
      try {
        handle = await fsp.open(real, 'r');
      } catch {
        throw new SourceNotFoundError(relativePath);
      }
      return handle.createReadStream();
    },
  });
}
