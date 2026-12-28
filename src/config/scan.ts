/** 原本ディレクトリを走査する間隔の設定(F-002 基準42)。値は環境変数から読む。未設定なら、同梱の既定値のファイルの値を使う */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 走査の間隔(秒)。1 以上の整数 */
export const ENV_SCAN_INTERVAL_SECONDS = 'FILETTO_SCAN_INTERVAL_SECONDS';

/** 解釈できない値 */
export class ScanConfigError extends Error {
  readonly variable: string;

  constructor(variable: string, value: string) {
    super(`環境変数 ${variable} の値「${value}」は解釈できない値です(1 以上の整数を設定してください)`);
    this.name = 'ScanConfigError';
    this.variable = variable;
  }
}

const POSITIVE_INTEGER = /^[1-9][0-9]*$/;
const BUNDLED_DEFAULTS = fileURLToPath(new URL('../../config/defaults.json', import.meta.url));

function bundledValue(variable: string, defaultsPath: string): string {
  try {
    const value = (JSON.parse(readFileSync(defaultsPath, 'utf8')) as Record<string, unknown>)[variable];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

export function loadScanConfig(env: Readonly<Record<string, string | undefined>>, options: { defaultsPath?: string } = {}): { readonly intervalMs: number } {
  const value = env[ENV_SCAN_INTERVAL_SECONDS] || bundledValue(ENV_SCAN_INTERVAL_SECONDS, options.defaultsPath ?? BUNDLED_DEFAULTS);
  if (!POSITIVE_INTEGER.test(value) || !Number.isSafeInteger(Number(value))) throw new ScanConfigError(ENV_SCAN_INTERVAL_SECONDS, value);
  return { intervalMs: Number(value) * 1000 };
}
