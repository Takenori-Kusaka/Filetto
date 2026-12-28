/** 検索の単位(チャンク)の大きさの設定。値は環境変数から読む。未設定の変数は、同梱の既定値のファイルの値を使う */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 1 つのチャンクの字数。1 以上の整数 */
export const ENV_CHUNK_CHARACTERS = 'FILETTO_CHUNK_CHARACTERS';
/** 隣り合うチャンクの重なりの字数。0 以上で、チャンクの字数より小さい整数 */
export const ENV_CHUNK_OVERLAP_CHARACTERS = 'FILETTO_CHUNK_OVERLAP_CHARACTERS';

export interface ChunkConfig {
  readonly characters: number;
  readonly overlap: number;
}

/** 解釈できない値 */
export class ChunkConfigError extends Error {
  readonly variable: string;

  constructor(variable: string, value: string, hint: string) {
    super(`環境変数 ${variable} の値「${value}」は解釈できない値です(${hint})`);
    this.name = 'ChunkConfigError';
    this.variable = variable;
  }
}

const INTEGER = /^(0|[1-9][0-9]*)$/;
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

export function loadChunkConfig(env: Readonly<Record<string, string | undefined>>, options: { defaultsPath?: string } = {}): ChunkConfig {
  const read = (variable: string, accepts: (value: number) => boolean, hint: string): number => {
    const value = valueOf(env, variable, options.defaultsPath ?? BUNDLED_DEFAULTS);
    if (!INTEGER.test(value) || !Number.isSafeInteger(Number(value)) || !accepts(Number(value))) throw new ChunkConfigError(variable, value, hint);
    return Number(value);
  };
  const characters = read(ENV_CHUNK_CHARACTERS, (value) => value >= 1, '1 以上の整数を設定してください');
  const overlap = read(ENV_CHUNK_OVERLAP_CHARACTERS, (value) => value < characters, `0 以上で、チャンクの字数 ${characters} より小さい整数を設定してください`);
  return { characters, overlap };
}
