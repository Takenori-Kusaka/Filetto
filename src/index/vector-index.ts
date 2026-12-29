/** 埋め込みの索引(ADR-0009 決定3)。SQLite の BLOB に保存し、メモリへ載せて全件と内積を比べる */
import { randomUUID } from 'node:crypto';
import type { Ledger } from '../ledger/index.js';
import { openChangeDetector } from './change-detector.js';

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

/** ほかのプロセスと同じデータベースを使う索引 */
export interface SharedVectorIndex extends VectorIndex {
  /** ほかのプロセスが保存した変更を取り込む。変更が無ければ何もしない */
  sync(): void;
}

const SCHEMA: readonly string[] = [
  'CREATE TABLE vector_model(model TEXT NOT NULL)',
  'CREATE TABLE vectors(content_hash TEXT PRIMARY KEY, data BLOB NOT NULL)',
  // 保存し直すたびに変わる値。ほかのプロセスが、読み直すものを見分ける
  "ALTER TABLE vectors ADD COLUMN generation TEXT NOT NULL DEFAULT ''",
];

/** model: ベクトルを作ったモデルの版。保存済みのものと違えば比べられないので、保存済みのベクトルを捨てて空から始める */
export function openVectorIndex(options: { readonly ledger: Ledger; readonly dimensions: number; readonly model: string }): SharedVectorIndex {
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
  const generations = new Map<string, string>();
  const changes = openChangeDetector(ledger);
  const sync = (): void => {
    if (!changes.changed()) return;
    const stored = new Map(ledger.all<{ content_hash: string; generation: string }>('SELECT content_hash, generation FROM vectors').map((row) => [row.content_hash, row.generation]));
    for (const contentHash of [...loaded.keys()]) if (!stored.has(contentHash)) loaded.delete(contentHash);
    for (const [contentHash, generation] of stored) {
      if (loaded.has(contentHash) && generations.get(contentHash) === generation) continue;
      const row = ledger.get<{ data: Uint8Array }>('SELECT data FROM vectors WHERE content_hash = ?', contentHash);
      if (row === undefined) continue;
      // Float32Array は 4 の倍数の位置から始まる必要が在るので、写してから読む
      loaded.set(contentHash, new Float32Array(Uint8Array.from(row.data).buffer));
      generations.set(contentHash, generation);
    }
  };
  sync();

  return Object.freeze({
    has: (contentHash: string) => loaded.has(contentHash),
    sync,
    add(contentHash: string, vectors: readonly Float32Array[]): void {
      if (vectors.some((vector) => vector.length !== dimensions)) throw new Error(`ベクトルの次元が ${dimensions} ではありません`);
      const flat = new Float32Array(vectors.length * dimensions);
      vectors.forEach((vector, ordinal) => flat.set(vector, ordinal * dimensions));
      const generation = randomUUID();
      ledger.run(
        'INSERT INTO vectors(content_hash, data, generation) VALUES(?, ?, ?) ON CONFLICT(content_hash) DO UPDATE SET data = excluded.data, generation = excluded.generation',
        contentHash,
        new Uint8Array(flat.buffer),
        generation,
      );
      generations.set(contentHash, generation);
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
