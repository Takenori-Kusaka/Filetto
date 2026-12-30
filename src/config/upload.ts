/** アップロードの上限の設定(F-006 基準 4)。運用に依る値は環境変数から読む(context/standards/extensibility.md) */
import { ConfigError } from './index.js';

/** 1 つのファイルの大きさの上限(バイト)。1 以上の整数 */
export const ENV_MAX_UPLOAD_BYTES = 'FILETTO_MAX_UPLOAD_BYTES';
export const DEFAULT_MAX_UPLOAD_BYTES = 1024 ** 3;

export function loadUploadConfig(env: Readonly<Record<string, string | undefined>>): { readonly maxUploadBytes: number } {
  const value = env[ENV_MAX_UPLOAD_BYTES] || String(DEFAULT_MAX_UPLOAD_BYTES);
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new ConfigError([ENV_MAX_UPLOAD_BYTES]);
  return { maxUploadBytes: Number(value) };
}
