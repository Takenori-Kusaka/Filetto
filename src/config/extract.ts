/**
 * 抽出の設定(F-002 基準38)。値は環境変数から読む。未設定の変数は、同梱の既定値のファイル(config/defaults.json)の値を使う。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 抽出の子プロセスの数。1 以上の整数 */
export const ENV_EXTRACT_CONCURRENCY = 'FILETTO_EXTRACT_CONCURRENCY';
/** 1 件の抽出の上限の時間(秒)。1 以上の整数 */
export const ENV_EXTRACT_TIMEOUT_SECONDS = 'FILETTO_EXTRACT_TIMEOUT_SECONDS';

export interface ExtractConfig {
  readonly concurrency: number;
  readonly timeoutMs: number;
}

/** 解釈できない値 */
export class ExtractConfigError extends Error {
  readonly variable: string;

  constructor(variable: string, value: string) {
    super(`環境変数 ${variable} の値「${value}」は解釈できない値です(1 以上の整数を設定してください)`);
    this.name = 'ExtractConfigError';
    this.variable = variable;
  }
}

const POSITIVE_INTEGER = /^[1-9][0-9]*$/;
const BUNDLED_DEFAULTS = fileURLToPath(new URL('../../config/defaults.json', import.meta.url));

function valueOf(env: Readonly<Record<string, string | undefined>>, variable: string, defaultsPath: string): string {
  const fromEnv = env[variable];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  try {
    const value = (JSON.parse(readFileSync(defaultsPath, 'utf8')) as Record<string, unknown>)[variable];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

export function loadExtractConfig(env: Readonly<Record<string, string | undefined>>, options: { defaultsPath?: string } = {}): ExtractConfig {
  const read = (variable: string): number => {
    const value = valueOf(env, variable, options.defaultsPath ?? BUNDLED_DEFAULTS);
    if (!POSITIVE_INTEGER.test(value) || !Number.isSafeInteger(Number(value))) throw new ExtractConfigError(variable, value);
    return Number(value);
  };
  return { concurrency: read(ENV_EXTRACT_CONCURRENCY), timeoutMs: read(ENV_EXTRACT_TIMEOUT_SECONDS) * 1000 };
}
