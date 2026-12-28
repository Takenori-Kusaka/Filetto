/** モデルの置き場と、検索の点の統合の比率の設定(F-002 基準20・41)。値は環境変数から読む */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** モデルのファイルの置き場。未設定なら、派生物のディレクトリの下の models */
export const ENV_MODEL_PATH = 'FILETTO_MODEL_PATH';
/** 全文検索と埋め込みの点を統合する比率(例 3:7) */
export const ENV_SEARCH_WEIGHTS = 'FILETTO_SEARCH_WEIGHTS';

/** 解釈できない値 */
export class SearchConfigError extends Error {
  readonly variable: string;

  constructor(variable: string, value: string) {
    super(`環境変数 ${variable} の値「${value}」は解釈できない値です(0 以上の数 2 つを「3:7」の形で設定してください。両方を 0 にはできません)`);
    this.name = 'SearchConfigError';
    this.variable = variable;
  }
}

const WEIGHTS = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/;
const BUNDLED_DEFAULTS = fileURLToPath(new URL('../../config/defaults.json', import.meta.url));

export function loadModelConfig(env: Readonly<Record<string, string | undefined>>, options: { derivedPath: string }): { readonly modelPath: string } {
  const raw = env[ENV_MODEL_PATH];
  return { modelPath: raw === undefined || raw === '' ? path.join(options.derivedPath, 'models') : path.resolve(raw) };
}

function bundledValue(variable: string, defaultsPath: string): string {
  try {
    const value = (JSON.parse(readFileSync(defaultsPath, 'utf8')) as Record<string, unknown>)[variable];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

export function loadSearchWeights(
  env: Readonly<Record<string, string | undefined>>,
  options: { defaultsPath?: string } = {},
): { readonly text: number; readonly vector: number } {
  const value = env[ENV_SEARCH_WEIGHTS] || bundledValue(ENV_SEARCH_WEIGHTS, options.defaultsPath ?? BUNDLED_DEFAULTS);
  const matched = WEIGHTS.exec(value);
  const text = Number(matched?.[1]);
  const vector = Number(matched?.[2]);
  if (matched === null || !Number.isFinite(text + vector) || text + vector === 0) throw new SearchConfigError(ENV_SEARCH_WEIGHTS, value);
  return { text, vector };
}
