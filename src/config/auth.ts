/** 認可の設定(F-003 基準 29・31・33・54)。公開鍵とローカルポリシーは、起動のときに 1 回だけ読む */
import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** 'on' で、認可を適用する。未設定と 'off' は適用しない */
export const ENV_AUTH = 'FILETTO_AUTH';
/** JWT の署名を検証する公開鍵(JWK Set の JSON)のファイル */
export const ENV_AUTH_PUBLIC_KEYS_PATH = 'FILETTO_AUTH_PUBLIC_KEYS_PATH';
export const ENV_AUTH_ISSUER = 'FILETTO_AUTH_ISSUER';
export const ENV_AUTH_AUDIENCE = 'FILETTO_AUTH_AUDIENCE';
/** スコープの名前ごとに見せるフォルダを決めるファイル */
export const ENV_AUTH_POLICY_PATH = 'FILETTO_AUTH_POLICY_PATH';

export interface AccessPolicy {
  readonly version: string;
  /** スコープの名前 → 見せるフォルダ(原本ディレクトリからの相対パス。区切りは '/'。'' は全体) */
  readonly scopes: ReadonlyMap<string, readonly string[]>;
}

export interface AuthConfig {
  /** 公開鍵だけを持つ JWK Set */
  readonly keys: readonly Readonly<Record<string, unknown>>[];
  readonly issuer: string;
  readonly audience: string;
  readonly policy: AccessPolicy;
}

export class AuthConfigError extends Error {
  constructor(problems: readonly string[]) {
    super(`認可の設定を使えません(${ENV_AUTH}=on)。${problems.join('。')}`);
    this.name = 'AuthConfigError';
  }
}

type Env = Readonly<Record<string, string | undefined>>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** 秘密鍵と共有秘密だけが持つ項目(RFC 7518 6.3.2・6.2.2・6.4、RFC 8037) */
const SECRET_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];

/** 受理する署名の方式(ADR-0011 決定2)に使える公開鍵か */
function isUsable(jwk: Record<string, unknown>): boolean {
  const key = createPublicKey({ key: jwk as never, format: 'jwk' });
  if (key.asymmetricKeyType === 'rsa') return (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048;
  return key.asymmetricKeyType === 'ed25519' || (key.asymmetricKeyType === 'ec' && jwk['crv'] === 'P-256');
}

function readJson(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error('ファイルを読めません');
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    // 解釈の誤りの文言は、中身の一部を含むことがあるので出さない
    throw new Error('JSON として読めません');
  }
}

function readKeys(file: string): AuthConfig['keys'] {
  const parsed = readJson(file);
  const keys = isObject(parsed) ? parsed['keys'] : undefined;
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every(isObject)) throw new Error('keys に公開鍵がありません');
  if (keys.some((key) => key['kty'] === 'oct' || SECRET_MEMBERS.some((name) => name in key))) {
    throw new Error('公開鍵でない鍵(秘密鍵または共有秘密)が入っています');
  }
  let usable: Record<string, unknown>[];
  try {
    usable = keys.filter(isUsable);
  } catch {
    throw new Error('公開鍵として読めない鍵が入っています');
  }
  if (usable.length === 0) throw new Error('使える公開鍵(2048 ビット以上の RSA、P-256、Ed25519)がありません');
  return usable;
}

/** 整えたフォルダのパス。原本ディレクトリの中を指さなければ undefined */
function toFolder(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const unified = value.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) return undefined;
  const parts = unified.split('/').filter((part) => part !== '' && part !== '.');
  return parts.includes('..') ? undefined : parts.join('/');
}

function readPolicy(file: string): AccessPolicy {
  const parsed = readJson(file);
  const { version, scopes } = isObject(parsed) ? parsed : {};
  if (typeof version !== 'string' || version.trim() === '') throw new Error('version(空でない文字列)がありません');
  if (!isObject(scopes)) throw new Error('scopes がありません');
  return {
    version,
    scopes: new Map(
      Object.entries(scopes).map(([name, folders]) => {
        const paths = Array.isArray(folders) ? folders.map(toFolder) : [undefined];
        if (paths.includes(undefined)) throw new Error(`scopes の ${name} が、原本ディレクトリの中のフォルダの一覧ではありません`);
        return [name, paths as string[]];
      }),
    ),
  };
}

/** 適用しないときは undefined。適用する設定で 1 つでも欠けていれば AuthConfigError(欠けているものをすべて挙げる) */
export function loadAuthConfig(env: Env): AuthConfig | undefined {
  const mode = env[ENV_AUTH] ?? '';
  if (mode === '' || mode === 'off') return undefined;
  if (mode !== 'on') throw new AuthConfigError([`環境変数 ${ENV_AUTH} は on か off です`]);

  const problems: string[] = [];
  const read = <T>(name: string, use: (value: string) => T): T | undefined => {
    const value = env[name];
    if (value === undefined || value.trim() === '') {
      problems.push(`環境変数 ${name} がありません`);
      return undefined;
    }
    try {
      return use(value);
    } catch (error) {
      problems.push(`環境変数 ${name}: ${(error as Error).message}`);
      return undefined;
    }
  };
  const keys = read(ENV_AUTH_PUBLIC_KEYS_PATH, readKeys);
  const issuer = read(ENV_AUTH_ISSUER, String);
  const audience = read(ENV_AUTH_AUDIENCE, String);
  const policy = read(ENV_AUTH_POLICY_PATH, readPolicy);
  if (keys === undefined || issuer === undefined || audience === undefined || policy === undefined) throw new AuthConfigError(problems);
  return { keys, issuer, audience, policy };
}
