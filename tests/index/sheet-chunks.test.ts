import { describe, expect, it } from 'vitest';
import type { Segment } from '../../src/derived/index.js';
import { toChunks } from '../../src/index/index.js';

const row = (sheet: string, number: number, values: string): Segment => ({
  text: `${sheet} 行${number}: ${values}`,
  position: { kind: 'sheet-cell', sheet, row: number, columns: [1] },
});

describe('Excel の行のチャンク(toChunks)', () => {
  it('F-002/AC-18 行ごとの見出し(シート名と行番号)を除き、シート名はシートの先頭に 1 回だけ入れる。位置は残す', () => {
    const [chunk, ...rest] = toChunks([row('売上', 2, '品名 | 数量'), row('売上', 3, 'りんご | 3'), row('在庫', 1, 'みかん | 5')], { characters: 400, overlap: 100 });

    expect(rest).toEqual([]);
    expect(chunk?.text).toBe('売上\n品名 | 数量\nりんご | 3\n在庫\nみかん | 5');
    expect(chunk?.positions.map((position) => [position['sheet'], position['row']])).toEqual([
      ['売上', 2],
      ['売上', 3],
      ['在庫', 1],
    ]);
  });

  it('F-002/AC-18 見出しの形に見える文でも、位置がシートの行でなければ変えない', () => {
    const segments: Segment[] = [{ text: '売上 行2: 品名', position: { kind: 'ordinal', index: 0 } }];

    expect(toChunks(segments, { characters: 400, overlap: 100 })[0]?.text).toBe('売上 行2: 品名');
  });

  it('F-002/AC-18 位置と合わない見出しは除かない', () => {
    const segments: Segment[] = [{ text: '売上 行9: 品名', position: { kind: 'sheet-cell', sheet: '売上', row: 2, columns: [1] } }];

    expect(toChunks(segments, { characters: 400, overlap: 100 })[0]?.text).toContain('売上 行9: 品名');
  });
});
