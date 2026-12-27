/** ゴミ箱の置き場の設定。運用に依る値は環境変数から読む(context/standards/extensibility.md) */
import path from 'node:path';
import { ConfigError } from './index.js';

/** ゴミ箱のディレクトリ。原本ディレクトリの外で、同じボリュームに置く */
export const ENV_TRASH_PATH = 'FILETTO_TRASH_PATH';

export interface TrashConfig {
  readonly trashPath: string;
}

/** 未設定のときと、原本ディレクトリと同じ・その中を指すときは ConfigError */
export function loadTrashConfig(env: Readonly<Record<string, string | undefined>>, options: { sourcePath: string }): TrashConfig {
  const raw = env[ENV_TRASH_PATH];
  if (raw === undefined || raw === '') throw new ConfigError([ENV_TRASH_PATH]);
  const trashPath = path.resolve(raw);
  const relative = path.relative(path.resolve(options.sourcePath), trashPath);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) throw new ConfigError([ENV_TRASH_PATH]);
  return { trashPath };
}
