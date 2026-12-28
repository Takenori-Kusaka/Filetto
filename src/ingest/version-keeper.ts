/** 走査で見つけた内容を、バージョンとして保管する(F-002 基準43・44。F-001 基準15) */
import type { FileKeys } from '../files/index.js';
import type { SourceRoot } from '../storage/index.js';
import type { VersionStore } from '../version/index.js';
import type { Catalog, CatalogFile } from './catalog.js';
import { readSource } from './read-source.js';

export interface VersionKeeperReport {
  /** 今回保管したファイル(path の昇順) */
  readonly saved: readonly string[];
  /** 保管できなかったもの(次の回でやり直す) */
  readonly failed: readonly { readonly path: string; readonly message: string }[];
}

export interface VersionKeeper {
  /** 一覧のファイルのうち、いまの内容をまだ保管していないものを保管する。例外を投げない */
  run(): Promise<VersionKeeperReport>;
}

export function openVersionKeeper(options: {
  readonly catalog: Pick<Catalog, 'files'>;
  readonly source: SourceRoot;
  readonly fileKeys: FileKeys;
  readonly versions: VersionStore;
}): VersionKeeper {
  const { catalog, source, fileKeys, versions } = options;
  /** fileKey → 最後に保管した内容のハッシュ */
  const latest = new Map<string, string | undefined>();

  /** 保管したら true、すでに保管してあれば false */
  const keep = async (file: CatalogFile): Promise<boolean> => {
    const fileKey = fileKeys.assign(file.path);
    if (!latest.has(fileKey)) latest.set(fileKey, (await versions.list(fileKey)).at(-1)?.contentHash);
    if (latest.get(fileKey) === file.contentHash) return false;
    const { content, contentHash } = await readSource(source, file.path);
    if (contentHash !== file.contentHash) throw new Error('走査の後に書き換えられました。次の走査で保管します');
    await versions.save(fileKey, content);
    latest.set(fileKey, contentHash);
    return true;
  };

  const runOnce = async (): Promise<VersionKeeperReport> => {
    const saved: string[] = [];
    const failed: { path: string; message: string }[] = [];
    for (const file of catalog.files()) {
      try {
        if (await keep(file)) saved.push(file.path);
      } catch (error) {
        failed.push({ path: file.path, message: (error instanceof Error ? error.message : String(error)) || '原因が分かりません' });
      }
    }
    return { saved, failed };
  };

  let running: Promise<VersionKeeperReport> | undefined;
  return Object.freeze({
    run(): Promise<VersionKeeperReport> {
      running ??= runOnce().finally(() => {
        running = undefined;
      });
      return running;
    },
  });
}
