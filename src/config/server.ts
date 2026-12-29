/** サーバーの待ち受けと原本ディレクトリの設定。運用に依る値は環境変数から読む(context/standards/extensibility.md) */
import { isWithin, realLocation } from '../support/paths.js';
import { ConfigError, ENV_LORE_PATH } from './index.js';

export const ENV_SOURCE_PATH = 'FILETTO_SOURCE_PATH';
export const ENV_HOST = 'FILETTO_HOST';
export const ENV_PORT = 'FILETTO_PORT';
/** 組み込み先のアプリのオリジン。カンマ区切り */
export const ENV_ALLOWED_ORIGINS = 'FILETTO_ALLOWED_ORIGINS';
/** 追加で受け付ける Host のホスト名。カンマ区切り */
export const ENV_ALLOWED_HOSTS = 'FILETTO_ALLOWED_HOSTS';

/** 全経路を載せるパス(逆プロキシで利用者のアプリのサブパスへ載せるとき。ADR-0007 決定3)。'/' で始め、'..' を含めない */
export const ENV_BASE_PATH = 'FILETTO_BASE_PATH';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8787;

export interface ServerConfig {
  readonly sourcePath: string;
  readonly host: string;
  readonly port: number;
  readonly allowedOrigins: readonly string[];
  readonly allowedHosts: readonly string[];
  /** '' か、'/' で始まり末尾に '/' の無いパス */
  readonly basePath: string;
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

export function loadServerConfig(env: Readonly<Record<string, string | undefined>>): ServerConfig {
  const invalid: string[] = [];

  const sourcePath = env[ENV_SOURCE_PATH];
  if (sourcePath === undefined || sourcePath === '') invalid.push(ENV_SOURCE_PATH);
  // 台帳は全部のファイルの名前と履歴を持つので、文書として見せない
  else if (env[ENV_LORE_PATH] && isWithin(realLocation(env[ENV_LORE_PATH]), realLocation(sourcePath))) invalid.push(ENV_LORE_PATH);

  let port = DEFAULT_PORT;
  const rawPort = env[ENV_PORT];
  if (rawPort !== undefined && rawPort !== '') {
    port = /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) invalid.push(ENV_PORT);
  }

  let basePath = '';
  const rawBasePath = env[ENV_BASE_PATH];
  if (rawBasePath !== undefined && rawBasePath !== '') {
    basePath = rawBasePath.replace(/\/+$/, '');
    // // や /\ で始まる値は、ブラウザがよそのホストと読む
    if (!rawBasePath.startsWith('/') || rawBasePath.includes('..') || basePath.includes('//') || basePath.includes('\\')) invalid.push(ENV_BASE_PATH);
  }

  if (invalid.length > 0) throw new ConfigError(invalid);

  const host = env[ENV_HOST];
  return {
    sourcePath: sourcePath as string,
    host: host === undefined || host === '' ? DEFAULT_HOST : host,
    port,
    allowedOrigins: list(env[ENV_ALLOWED_ORIGINS]),
    allowedHosts: list(env[ENV_ALLOWED_HOSTS]),
    basePath,
  };
}
