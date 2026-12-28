import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDerivedStore } from '../../src/derived/index.js';
import type { DerivedStore } from '../../src/derived/index.js';
import { openVectorIndex } from '../../src/index/index.js';
import type { VectorHit, VectorIndex } from '../../src/index/index.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const MODEL = 'zzq-model@1';

const vector = (...values: number[]): Float32Array => Float32Array.from(values);
const QUERY = vector(1, 0, 0);

function keys(hits: readonly VectorHit[]): string[] {
  return hits.map((hit) => `${hit.contentHash.slice(0, 1)}${hit.ordinal}`);
}

describe('ベクトルの索引(openVectorIndex)', () => {
  let tempRoot: string;
  let store: DerivedStore;

  function openStore(): void {
    store = openDerivedStore({ derivedPath: path.join(tempRoot, 'derived') });
  }

  function openIndex(model = MODEL, dimensions = 3): VectorIndex {
    return openVectorIndex({ ledger: store.ledger, dimensions, model });
  }

  function reopen(model = MODEL): VectorIndex {
    store.close();
    openStore();
    return openIndex(model);
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-vector-index-')));
    openStore();
  });

  afterEach(() => {
    try {
      store.close();
    } catch {
      // cleanup only
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('検索', () => {
    it('F-002/AC-19 内積の高い順に、負の点も含めて全件を返す', () => {
      const index = openIndex();
      index.add(HASH_A, [vector(0.6, 0.8, 0), vector(-1, 0, 0)]);
      index.add(HASH_B, [vector(0, 1, 0), vector(1, 0, 0)]);

      const hits = index.search(QUERY);

      expect(keys(hits)).toEqual(['b1', 'a0', 'b0', 'a1']);
      expect(hits.map((hit) => hit.contentHash)).toEqual([HASH_B, HASH_A, HASH_B, HASH_A]);
      [1, 0.6, 0, -1].forEach((score, position) => expect(hits[position]?.score).toBeCloseTo(score, 6));
    });

    it('F-002/AC-19 点は、すべての次元を使った内積', () => {
      const index = openIndex();
      index.add(HASH_A, [vector(0.6, 0, 0.8)]);

      expect(index.search(vector(0, 0.6, 0.8))[0]?.score).toBeCloseTo(0.64, 6);
    });

    it('F-002/AC-19 同じ点は contentHash・ordinal の順', () => {
      const index = openIndex();
      const same = vector(0.6, 0.8, 0);
      index.add(HASH_C, [same]);
      index.add(HASH_A, Array.from({ length: 12 }, () => same));
      index.add(HASH_B, [same, same]);

      expect(keys(index.search(QUERY))).toEqual([...Array.from({ length: 12 }, (_, ordinal) => `a${ordinal}`), 'b0', 'b1', 'c0']);
    });

    it('F-002/AC-19 limit は点の高い方からの件数', () => {
      const index = openIndex();
      index.add(HASH_A, [vector(0, 1, 0), vector(1, 0, 0), vector(0.6, 0.8, 0)]);

      expect(keys(index.search(QUERY, { limit: 2 }))).toEqual(['a1', 'a2']);
      expect(keys(index.search(QUERY, { limit: 10 }))).toEqual(['a1', 'a2', 'a0']);
    });

    it('F-002/AC-19 limit を省くと、件数が多くても全件を返す', () => {
      const index = openIndex();
      index.add(HASH_A, Array.from({ length: 150 }, () => vector(1, 0, 0)));

      expect(index.search(QUERY)).toHaveLength(150);
    });

    it('F-002/AC-19 only に在る内容だけから、limit の件数を選ぶ', () => {
      const index = openIndex();
      index.add(HASH_A, [vector(1, 0, 0)]);
      index.add(HASH_B, [vector(0.6, 0.8, 0), vector(0, 1, 0)]);
      index.add(HASH_C, [vector(0.8, 0.6, 0)]);

      expect(keys(index.search(QUERY, { only: new Set([HASH_B, HASH_C]) }))).toEqual(['c0', 'b0', 'b1']);
      expect(keys(index.search(QUERY, { only: new Set([HASH_B, HASH_C]), limit: 1 }))).toEqual(['c0']);
      expect(index.search(QUERY, { only: new Set() })).toEqual([]);
    });

    it('F-002/AC-19 何も加えていなければ空', () => {
      expect(openIndex().search(QUERY)).toEqual([]);
    });
  });

  describe('追加・置き換え・削除', () => {
    it('F-002/AC-19 同じ contentHash を加えると丸ごと置き換える', () => {
      const index = openIndex();
      index.add(HASH_A, [vector(1, 0, 0), vector(1, 0, 0), vector(1, 0, 0)]);
      index.add(HASH_A, [vector(0, 1, 0)]);

      for (const target of [index, reopen()]) {
        const hits = target.search(QUERY);
        expect(keys(hits)).toEqual(['a0']);
        expect(hits[0]?.score).toBe(0);
      }
    });

    it('F-002/AC-19 remove は、在れば消して true、無ければ false', () => {
      const index = openIndex();
      index.add(HASH_A, [vector(1, 0, 0)]);
      index.add(HASH_B, [vector(0, 1, 0)]);

      expect(index.has(HASH_A)).toBe(true);
      expect(index.has(HASH_C)).toBe(false);
      expect(index.remove(HASH_C)).toBe(false);
      expect(index.remove(HASH_A)).toBe(true);
      expect(index.remove(HASH_A)).toBe(false);

      for (const target of [index, reopen()]) {
        expect(target.has(HASH_A)).toBe(false);
        expect(target.has(HASH_B)).toBe(true);
        expect(keys(target.search(QUERY))).toEqual(['b0']);
      }
    });

    it.each([
      ['短い', [vector(1, 0)]],
      ['長い', [vector(1, 0, 0, 0)]],
      ['2 件目だけが違う', [vector(1, 0, 0), vector(1, 0)]],
    ] as ReadonlyArray<readonly [string, readonly Float32Array[]]>)(
      'F-002/AC-19 次元の違うベクトル(%s)は例外になり、何も変わらない',
      (_label, vectors) => {
        const index = openIndex();
        index.add(HASH_A, [vector(0.6, 0.8, 0)]);
        const before = index.search(QUERY);

        expect(() => index.add(HASH_A, vectors)).toThrow();
        expect(() => index.add(HASH_B, vectors)).toThrow();

        for (const target of [index, reopen()]) {
          expect(target.search(QUERY)).toEqual(before);
          expect(target.has(HASH_A)).toBe(true);
          expect(target.has(HASH_B)).toBe(false);
        }
      },
    );
  });

  describe('保存', () => {
    it('F-002/AC-19 閉じて開き直しても同じ結果で、値は float32 で一致する', () => {
      const index = openIndex();
      index.add(HASH_A, [vector(0.1, 0.2, 0.3), vector(1 / 3, -2 / 3, 2 / 3)]);
      index.add(HASH_B, [vector(0.7, 0.1, -0.5)]);
      const queries = [vector(1, 0, 0), vector(0, 1, 0), vector(0, 0, 1), vector(0.3, 0.5, 0.7)];
      const before = queries.map((query) => index.search(query));

      const reopened = reopen();

      expect(queries.map((query) => reopened.search(query))).toEqual(before);
      // A query along one axis reads one value back.
      expect(reopened.search(vector(1, 0, 0)).find((hit) => hit.contentHash === HASH_B)?.score).toBe(Math.fround(0.7));
    });

    it('F-002/AC-19 model を替えて開き直すと、保存済みのベクトルを捨てて空から始める', () => {
      openIndex().add(HASH_A, [vector(1, 0, 0)]);

      const other = reopen('zzq-model@2');
      expect(other.has(HASH_A)).toBe(false);
      expect(other.search(QUERY)).toEqual([]);

      other.add(HASH_B, [vector(0, 1, 0)]);
      expect(keys(reopen('zzq-model@2').search(QUERY))).toEqual(['b0']);

      const original = reopen();
      expect(original.has(HASH_A)).toBe(false);
      expect(original.has(HASH_B)).toBe(false);
      expect(original.search(QUERY)).toEqual([]);
    });
  });

  describe('速さ', () => {
    it('F-002/AC-19 384 次元・1 万件で、検索 1 回が 100 ミリ秒以内(5 回の中央値)', () => {
      const dimensions = 384;
      let seed = 1;
      const random = (): number => {
        seed = (seed * 48_271) % 2_147_483_647;
        return seed / 2_147_483_647 - 0.5;
      };
      const unit = (): Float32Array => {
        const values = Float32Array.from({ length: dimensions }, random);
        const length = Math.hypot(...values);
        return values.map((value) => value / length);
      };
      const index = openIndex(MODEL, dimensions);
      for (let file = 0; file < 100; file += 1) {
        index.add(file.toString(16).padStart(64, '0'), Array.from({ length: 100 }, unit));
      }

      const times: number[] = [];
      for (let round = 0; round < 5; round += 1) {
        const query = unit();
        const start = performance.now();
        const hits = index.search(query);
        times.push(performance.now() - start);
        expect(hits).toHaveLength(10_000);
      }

      const median = [...times].sort((a, b) => a - b)[2] as number;
      expect(median, `times: ${times.map((time) => time.toFixed(1)).join(', ')} ms`).toBeLessThanOrEqual(100);
    }, 120_000);
  });
});
