/** 同梱の画面(参照実装)の置き場の設定。運用に依る値は環境変数から読む(context/standards/extensibility.md) */
import * as fs from 'node:fs';
import path from 'node:path';

/** 画面の、まとめた静的なファイルのディレクトリ(index.html を持つ)。未設定なら、同梱の既定の場所を使う */
export const ENV_UI_PATH = 'FILETTO_UI_PATH';

export interface UiConfig {
  /** 画面のファイルのディレクトリ(絶対パス)。null は、画面を配らない */
  readonly uiDir: string | null;
}

export class UiConfigError extends Error {
  constructor(directory: string) {
    super(`設定の値を解釈できません。環境変数 ${ENV_UI_PATH} のディレクトリに index.html がありません: ${directory}`);
    this.name = 'UiConfigError';
  }
}

function hasIndex(directory: string): boolean {
  try {
    return fs.statSync(path.join(directory, 'index.html')).isFile();
  } catch {
    return false;
  }
}

/**
 * 設定されていれば、そのディレクトリに index.html が在ることを確かめる(無ければ UiConfigError)。
 * 未設定なら、options.defaultDir に index.html が在ればそれを使い、無ければ画面を配らない(誤りにしない)
 */
export function loadUiConfig(env: Readonly<Record<string, string | undefined>>, options: { defaultDir?: string } = {}): UiConfig {
  const raw = env[ENV_UI_PATH];
  if (raw !== undefined && raw !== '') {
    const uiDir = path.resolve(raw);
    if (!hasIndex(uiDir)) throw new UiConfigError(uiDir);
    return { uiDir };
  }
  if (options.defaultDir !== undefined && hasIndex(options.defaultDir)) return { uiDir: path.resolve(options.defaultDir) };
  return { uiDir: null };
}
