/** JWT の検証(F-003 基準 24・30・53、ADR-0011)。公開鍵だけで検証し、JWT を発行する処理は持たない */
import { createLocalJWKSet, errors, jwtVerify } from 'jose';
import type { JSONWebKeySet, JWTPayload, JWTVerifyOptions } from 'jose';

/** 受理する署名の方式。設定では変えられない(共有秘密の方式と none を、設定の誤りで受け入れないため) */
const ALGORITHMS = ['RS256', 'PS256', 'ES256', 'EdDSA'];

/** Authorization ヘッダーの値を受け取り、受理した JWT のクレームを返す。受理できなければ undefined(理由は返さない) */
export type TokenVerifier = (authorization: string | undefined) => Promise<JWTPayload | undefined>;

export function createTokenVerifier(options: { readonly keys: readonly object[]; readonly issuer: string; readonly audience: string; readonly clock: () => Date }): TokenVerifier {
  const keySet = createLocalJWKSet({ keys: options.keys } as unknown as JSONWebKeySet);

  return async (authorization) => {
    const token = /^Bearer +([\w.-]+) *$/i.exec(authorization ?? '')?.[1];
    if (token === undefined) return undefined;
    const checks: JWTVerifyOptions = {
      algorithms: ALGORITHMS,
      issuer: options.issuer,
      audience: options.audience,
      requiredClaims: ['exp'],
      clockTolerance: 0,
      currentDate: options.clock(),
    };
    try {
      return (await jwtVerify(token, keySet, checks)).payload;
    } catch (error) {
      if (!(error instanceof errors.JWKSMultipleMatchingKeys)) return undefined;
      // 鍵の番号(kid)が無く、合う形の鍵が複数在る。1 つずつ試す
      for await (const key of error) {
        try {
          return (await jwtVerify(token, key, checks)).payload;
        } catch {
          // 次の鍵を試す
        }
      }
      return undefined;
    }
  };
}
