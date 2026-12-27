/**
 * 保管領域の定期検証の間隔の設定(F-001 の定期検証の基準)。
 * 値は環境変数から読む。未設定なら、同梱の既定値のファイル(config/defaults.json)の同じ名前の値を使う。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RetentionConfigError } from './retention.js';

/** 保管領域の定期検証の間隔(分)。1 以上の整数 */
export const ENV_VERIFY_INTERVAL_MINUTES = 'FILETTO_VERIFY_INTERVAL_MINUTES';

const MINUTE_MS = 60 * 1000;
const POSITIVE_INTEGER = /^[1-9][0-9]*$/;
const BUNDLED_DEFAULTS = fileURLToPath(new URL('../../config/defaults.json', import.meta.url));

/** 解釈できない値は RetentionConfigError(variable は ENV_VERIFY_INTERVAL_MINUTES) */
export function loadVerificationConfig(
  env: Readonly<Record<string, string | undefined>>,
  options: { defaultsPath?: string } = {},
): { verifyIntervalMs: number } {
  let raw = env[ENV_VERIFY_INTERVAL_MINUTES];
  if (raw === undefined || raw === '') {
    try {
      const parsed: unknown = JSON.parse(readFileSync(options.defaultsPath ?? BUNDLED_DEFAULTS, 'utf8'));
      const value = (parsed as Record<string, unknown> | null)?.[ENV_VERIFY_INTERVAL_MINUTES];
      raw = typeof value === 'string' ? value : undefined;
    } catch {
      raw = undefined;
    }
  }
  const text = raw?.trim() ?? '';
  if (!POSITIVE_INTEGER.test(text) || !Number.isSafeInteger(Number(text) * MINUTE_MS)) {
    throw new RetentionConfigError(ENV_VERIFY_INTERVAL_MINUTES, raw ?? '', '1 以上の整数の分を指定する');
  }
  return { verifyIntervalMs: Number(text) * MINUTE_MS };
}
