/** 起動時の設定。運用に依る値は環境変数から読み、ソースに持たない(context/standards/extensibility.md) */

export interface Config {
  /** Lore の保管パス(F-001 基準18) */
  readonly loreStoragePath: string;
}

export const ENV_LORE_PATH = 'FILETTO_LORE_PATH';

export class ConfigError extends Error {
  /** 足りない環境変数の名前 */
  readonly missing: readonly string[];

  constructor(missing: readonly string[]) {
    super(`設定が不足しています。環境変数 ${missing.join(', ')} を設定してください`);
    this.name = 'ConfigError';
    this.missing = missing;
  }
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const loreStoragePath = env[ENV_LORE_PATH];
  if (loreStoragePath === undefined || loreStoragePath === '') {
    throw new ConfigError([ENV_LORE_PATH]);
  }
  return { loreStoragePath };
}

/** 起動時の設定の検査(F-001 基準19)。足りなければ標準エラー出力へ記録し、起動を中止する側へ終了コードを返す */
export function checkStartup(
  env: Readonly<Record<string, string | undefined>>,
  stderr: { write(text: string): unknown },
): { ok: true; config: Config } | { ok: false; exitCode: number } {
  try {
    return { ok: true, config: loadConfig(env) };
  } catch (error) {
    if (error instanceof ConfigError) {
      stderr.write(`filetto: 起動を中止します。${error.message}\n`);
      return { ok: false, exitCode: 78 };
    }
    throw error;
  }
}
