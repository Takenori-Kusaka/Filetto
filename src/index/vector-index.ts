/** 埋め込みの索引(ADR-0009 決定3)。SQLite の BLOB に保存し、メモリへ載せて全件と内積を比べる */
import type { Ledger } from '../ledger/index.js';

export interface VectorHit {
  readonly contentHash: string;
  readonly ordinal: number;
  /** 内積(長さ 1 のベクトルどうしなので cosine) */
  readonly score: number;
}

export interface VectorIndex {
  /** ordinal 順のベクトル。同じ contentHash が在れば丸ごと置き換える。次元が違えば例外 */
  add(contentHash: string, vectors: readonly Float32Array[]): void;
  remove(contentHash: string): boolean;
  has(contentHash: string): boolean;
  /** 点の高い順。同じ点は contentHash・ordinal の順。limit を省くと全件 */
  search(query: Float32Array, options?: { readonly limit?: number; readonly only?: ReadonlySet<string> }): readonly VectorHit[];
}

const SCHEMA: readonly string[] = [
  'CREATE TABLE vector_model(model TEXT NOT NULL)',
  'CREATE TABLE vectors(content_hash TEXT PRIMARY KEY, data BLOB NOT NULL)',
];

/** model: ベクトルを作ったモデルの版。保存済みのものと違えば比べられないので、保存済みのベクトルを捨てて空から始める */
export function openVectorIndex(options: { readonly ledger: Ledger; readonly dimensions: number; readonly model: string }): VectorIndex {
  const { ledger, dimensions } = options;
  ledger.migrate('vector-index', SCHEMA);
  ledger.transaction(() => {
    if (ledger.get<{ model: string }>('SELECT model FROM vector_model')?.model === options.model) return;
    ledger.run('DELETE FROM vectors');
    ledger.run('DELETE FROM vector_model');
    ledger.run('INSERT INTO vector_model(model) VALUES(?)', options.model);
  });

  /** 内容ごとに、ordinal 順のベクトルを 1 つの配列に並べたもの */
  const loaded = new Map<string, Float32Array>();
  for (const row of ledger.all<{ content_hash: string; data: Uint8Array }>('SELECT content_hash, data FROM vectors')) {
    // Float32Array は 4 の倍数の位置から始まる必要が在るので、写してから読む
    loaded.set(row.content_hash, new Float32Array(Uint8Array.from(row.data).buffer));
  }

  return Object.freeze({
    has: (contentHash: string) => loaded.has(contentHash),
    add(contentHash: string, vectors: readonly Float32Array[]): void {
      if (vectors.some((vector) => vector.length !== dimensions)) throw new Error(`ベクトルの次元が ${dimensions} ではありません`);
      const flat = new Float32Array(vectors.length * dimensions);
      vectors.forEach((vector, ordinal) => flat.set(vector, ordinal * dimensions));
      ledger.run(
        'INSERT INTO vectors(content_hash, data) VALUES(?, ?) ON CONFLICT(content_hash) DO UPDATE SET data = excluded.data',
        contentHash,
        new Uint8Array(flat.buffer),
      );
      loaded.set(contentHash, flat);
    },
    remove(contentHash: string): boolean {
      if (!loaded.has(contentHash)) return false;
      ledger.run('DELETE FROM vectors WHERE content_hash = ?', contentHash);
      return loaded.delete(contentHash);
    },
    search(query: Float32Array, searchOptions: { readonly limit?: number; readonly only?: ReadonlySet<string> } = {}): readonly VectorHit[] {
      if (query.length !== dimensions) throw new Error(`ベクトルの次元が ${dimensions} ではありません`);
      const hits: VectorHit[] = [];
      for (const [contentHash, flat] of loaded) {
        if (searchOptions.only !== undefined && !searchOptions.only.has(contentHash)) continue;
        for (let offset = 0; offset < flat.length; offset += dimensions) {
          let score = 0;
          for (let k = 0; k < dimensions; k += 1) score += (flat[offset + k] as number) * (query[k] as number);
          hits.push({ contentHash, ordinal: offset / dimensions, score });
        }
      }
      hits.sort((a, b) => b.score - a.score || (a.contentHash < b.contentHash ? -1 : a.contentHash > b.contentHash ? 1 : a.ordinal - b.ordinal));
      return searchOptions.limit === undefined ? hits : hits.slice(0, searchOptions.limit);
    },
  });
}
