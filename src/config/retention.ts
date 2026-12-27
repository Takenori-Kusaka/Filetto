/**
 * ゴミ箱の保持期間と、経過した項目を消す巡回の間隔の設定(F-001 の保持期間の基準: 環境変数から読む・無期限を受け付ける・ソースに値を持たない・解釈できない値で起動を中止する)。
 *
 * 値は環境変数から読む。未設定の変数は、同梱の既定値のファイル(config/defaults.json)の同じ名前の値を使う。
 * 既定の値そのものは、このファイルにも、ほかのソースにも書かない(基準 10)。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 保持期間。1 以上の整数(日数)か unlimited(無期限) */
export const ENV_TRASH_RETENTION_DAYS = 'FILETTO_TRASH_RETENTION_DAYS';
/** 経過した項目を消す巡回の間隔(分)。1 以上の整数 */
export const ENV_TRASH_SWEEP_INTERVAL_MINUTES = 'FILETTO_TRASH_SWEEP_INTERVAL_MINUTES';

export type Retention = { readonly kind: 'days'; readonly days: number } | { readonly kind: 'unlimited' };

export interface RetentionConfig {
  readonly retention: Retention;
  readonly sweepIntervalMs: number;
}

/** 解釈できない値 */
export class RetentionConfigError extends Error {
  /** 環境変数の名前 */
  readonly variable: string;
  /** 受け取った値(既定値のファイルから読めなかったときは空文字) */
  readonly value: string;

  constructor(variable: string, value: string, hint: string) {
    super(`環境変数 ${variable} の値「${value}」は解釈できない値です(${hint})`);
    this.name = 'RetentionConfigError';
    this.variable = variable;
    this.value = value;
  }
}

const MINUTE_MS = 60 * 1000;
const POSITIVE_INTEGER = /^[1-9][0-9]*$/;
const UNLIMITED = /^unlimited$/i;
const BUNDLED_DEFAULTS = fileURLToPath(new URL('../../config/defaults.json', import.meta.url));

/** 環境変数の値。未設定なら既定値のファイルの値。どちらからも得られなければ undefined */
function valueOf(env: Readonly<Record<string, string | undefined>>, variable: string, defaultsPath: string): string | undefined {
  const fromEnv = env[variable];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  try {
    const parsed: unknown = JSON.parse(readFileSync(defaultsPath, 'utf8'));
    const value = (parsed as Record<string, unknown> | null)?.[variable];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 環境変数を読む。解釈できない値は RetentionConfigError */
export function loadRetentionConfig(
  env: Readonly<Record<string, string | undefined>>,
  options: { defaultsPath?: string } = {},
): RetentionConfig {
  const defaultsPath = options.defaultsPath ?? BUNDLED_DEFAULTS;

  const rawRetention = valueOf(env, ENV_TRASH_RETENTION_DAYS, defaultsPath);
  const retentionText = rawRetention?.trim() ?? '';
  let retention: Retention;
  if (POSITIVE_INTEGER.test(retentionText) && Number.isSafeInteger(Number(retentionText))) {
    retention = { kind: 'days', days: Number(retentionText) };
  } else if (UNLIMITED.test(retentionText)) {
    retention = { kind: 'unlimited' };
  } else {
    throw new RetentionConfigError(ENV_TRASH_RETENTION_DAYS, rawRetention ?? '', '1 以上の整数の日数か unlimited を指定する');
  }

  const rawInterval = valueOf(env, ENV_TRASH_SWEEP_INTERVAL_MINUTES, defaultsPath);
  const intervalText = rawInterval?.trim() ?? '';
  if (!POSITIVE_INTEGER.test(intervalText) || !Number.isSafeInteger(Number(intervalText) * MINUTE_MS)) {
    throw new RetentionConfigError(ENV_TRASH_SWEEP_INTERVAL_MINUTES, rawInterval ?? '', '1 以上の整数の分を指定する');
  }

  return { retention, sweepIntervalMs: Number(intervalText) * MINUTE_MS };
}

/** 起動時の検査(解釈できない値で起動を中止する基準)。解釈できなければ標準エラー出力へ記録し、起動を中止する側へ終了コードを返す */
export function checkRetentionStartup(
  env: Readonly<Record<string, string | undefined>>,
  stderr: { write(text: string): unknown },
  options: { defaultsPath?: string } = {},
): { ok: true; config: RetentionConfig } | { ok: false; exitCode: number } {
  try {
    return { ok: true, config: loadRetentionConfig(env, options) };
  } catch (error) {
    if (error instanceof RetentionConfigError) {
      stderr.write(`filetto: 起動を中止します。${error.message}\n`);
      return { ok: false, exitCode: 78 };
    }
    throw error;
  }
}
