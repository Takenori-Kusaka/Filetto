/** 派生物(抽出テキスト・索引など)の置き場の設定。運用に依る値は環境変数から読む(context/standards/extensibility.md) */
import path from 'node:path';
import { ConfigError } from './index.js';

/** 派生物のディレクトリ。原本ディレクトリの外に置く */
export const ENV_DERIVED_PATH = 'FILETTO_DERIVED_PATH';

export interface DerivedConfig {
  readonly derivedPath: string;
}

/** 未設定のときと、原本ディレクトリと同じ・その中を指すときは ConfigError */
export function loadDerivedConfig(env: Readonly<Record<string, string | undefined>>, options: { sourcePath: string }): DerivedConfig {
  const raw = env[ENV_DERIVED_PATH];
  if (raw === undefined || raw === '') throw new ConfigError([ENV_DERIVED_PATH]);
  const derivedPath = path.resolve(raw);
  const relative = path.relative(path.resolve(options.sourcePath), derivedPath);
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (!outside) throw new ConfigError([ENV_DERIVED_PATH]);
  return { derivedPath };
}
