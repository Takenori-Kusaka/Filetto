/** 見せる範囲(F-003 基準 32)。JWT のスコープの名前を、ローカルポリシーのフォルダに直す */
import type { AccessPolicy } from '../config/auth.js';

/** JWT の中で、Filetto の値を置くクレームの名前 */
export const CLAIMS_KEY = 'https://filetto.example/claims';

export interface Scope {
  /** そのパスのファイルまたはフォルダを見せるか。path は SourceRoot.resolve が整えた形 */
  allows(path: string): boolean;
  /** 見せるフォルダへたどる途中のフォルダか(名前だけを見せる)。原本ディレクトリそのものは、いつも途中とみなす */
  leadsTo(path: string): boolean;
}

export function scopeOf(claims: Readonly<Record<string, unknown>>, policy: AccessPolicy): Scope {
  const own = claims[CLAIMS_KEY];
  const names: unknown = typeof own === 'object' && own !== null ? (own as Record<string, unknown>)['scope'] : undefined;
  // 形の違う scope は、何も見せない
  const granted = Array.isArray(names) && names.every((name) => typeof name === 'string') ? (names as string[]) : [];
  const folders = granted.flatMap((name) => policy.scopes.get(name) ?? []);

  return Object.freeze({
    allows: (path: string) => folders.some((folder) => folder === '' || path === folder || path.startsWith(`${folder}/`)),
    leadsTo: (path: string) => path === '' || folders.some((folder) => folder.startsWith(`${path}/`)),
  });
}
