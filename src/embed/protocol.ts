/** サーバーと、埋め込みの子プロセスの間でやり取りする形 */
export interface EmbedRequest {
  readonly id: number;
  readonly texts: readonly string[];
}

export type EmbedResponse = { readonly id: number; readonly ok: true; readonly vectors: readonly Float32Array[] } | { readonly id: number; readonly ok: false; readonly message: string };
