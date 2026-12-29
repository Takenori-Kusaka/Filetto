/** 検索と本文の応答の大きさの設定(F-003)。値は環境変数から読む。未設定の変数は、同梱の既定値のファイルの値を使う */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 検索の応答に載せる、未処理と失敗のファイルの一覧の件数。0 以上の整数 */
export const ENV_SEARCH_UNPROCESSED_LIMIT = 'FILETTO_SEARCH_UNPROCESSED_LIMIT';

/** 1 回の応答で返す抽出テキストの字数の上限。1 以上の整数 */
export const ENV_TEXT_LIMIT_CHARACTERS = 'FILETTO_TEXT_LIMIT_CHARACTERS';

export interface DocumentsConfig {
  readonly unprocessedLimit: number;
  readonly textLimit: number;
}

/** 解釈できない値 */
export class DocumentsConfigError extends Error {
  readonly variable: string;

  constructor(variable: string, value: string, hint: string) {
    super(`環境変数 ${variable} の値「${value}」は解釈できない値です(${hint})`);
    this.name = 'DocumentsConfigError';
    this.variable = variable;
  }
}

const INTEGER = /^(0|[1-9][0-9]*)$/;
const BUNDLED_DEFAULTS = fileURLToPath(new URL('../../config/defaults.json', import.meta.url));

function valueIn(file: string, variable: string): string {
  try {
    const value = (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)[variable];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

/** defaultsPath に項目が無ければ、同梱の既定値を使う */
export function loadDocumentsConfig(env: Readonly<Record<string, string | undefined>>, options: { defaultsPath?: string } = {}): DocumentsConfig {
  const { defaultsPath = BUNDLED_DEFAULTS } = options;
  const integer = (variable: string, minimum: number): number => {
    const value = env[variable] || valueIn(defaultsPath, variable) || valueIn(BUNDLED_DEFAULTS, variable);
    if (!INTEGER.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) {
      throw new DocumentsConfigError(variable, value, `${minimum} 以上の整数を設定してください`);
    }
    return Number(value);
  };
  return { unprocessedLimit: integer(ENV_SEARCH_UNPROCESSED_LIMIT, 0), textLimit: integer(ENV_TEXT_LIMIT_CHARACTERS, 1) };
}
