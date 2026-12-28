import { describe, expect, it } from 'vitest';
import type { Position, Segment } from '../../src/derived/index.js';
import { toChunks } from '../../src/index/index.js';
import type { Chunk } from '../../src/index/index.js';

function line(number: number): Position {
  return { kind: 'line', line: number };
}

function segment(text: string, position: Position | null = null): Segment {
  return { text, position };
}

function continued(text: string, position: Position | null = null): Segment {
  return { text, position, continues: true };
}

function texts(chunks: readonly Chunk[]): string[] {
  return chunks.map((chunk) => chunk.text);
}

/** Joins the chunks again, dropping the first `overlap` code points of every chunk but the first. */
function rejoin(chunks: readonly Chunk[], overlap: number): string {
  return chunks.map((chunk, index) => [...chunk.text].slice(index === 0 ? 0 : overlap).join('')).join('');
}

const WIDE = { characters: 1000, overlap: 100 };

describe('チャンクへの切り分け(toChunks)', () => {
  describe('[1] つなぎ方', () => {
    it('F-002/AC-18 continues の無い segment の前には、改行を 1 つ挟む', () => {
      const chunks = toChunks([segment('見出し'), segment('本文'), segment('end')], WIDE);

      expect(texts(chunks)).toEqual(['見出し\n本文\nend']);
    });

    it.each([
      ['漢字と漢字', '契約', '書類', '契約書類'],
      ['かなと漢字', 'この', '契約', 'この契約'],
      ['カタカナとかな', 'サーバ', 'から', 'サーバから'],
      ['全角の記号と漢字', '甲は、', '乙に', '甲は、乙に'],
      ['漢字と全角の記号', '契約', '「甲」', '契約「甲」'],
      ['英字と英字', 'hello', 'world', 'hello world'],
      ['漢字と英字', '契約', 'contract', '契約 contract'],
      ['英字と漢字', 'contract', '契約', 'contract 契約'],
      ['数字と漢字', '2026', '年', '2026 年'],
    ])('F-002/AC-18 continues の segment の前は、両側が日本語の字のときだけ何も挟まない(%s)', (_label, before, after, joined) => {
      expect(texts(toChunks([segment(before), continued(after)], WIDE))).toEqual([joined]);
    });

    it('F-002/AC-18 改行・空白・何も挟まない場合が混ざっても、読む順につなぐ', () => {
      const chunks = toChunks(
        [segment('第一条 契'), continued('約の'), continued('scope'), continued('of work'), segment('第二条')],
        WIDE,
      );

      expect(texts(chunks)).toEqual(['第一条 契約の scope of work\n第二条']);
    });
  });

  describe('[1] 窓で切る', () => {
    it('F-002/AC-18 characters 字の窓を、overlap 字ずつ重ねて切り、ordinal は 0 から順', () => {
      const chunks = toChunks([segment('abcdefghijklm')], { characters: 6, overlap: 2 });

      expect(texts(chunks)).toEqual(['abcdef', 'efghij', 'ijklm']);
      expect(chunks.map((chunk) => chunk.ordinal)).toEqual([0, 1, 2]);
    });

    it('F-002/AC-18 重なりが 0 なら、重ねずに切る', () => {
      expect(texts(toChunks([segment('abcdefgh')], { characters: 3, overlap: 0 }))).toEqual(['abc', 'def', 'gh']);
    });

    it.each([['abcde'], ['abcdef']])('F-002/AC-18 全部(%j)が 1 つの窓(6 字)に収まれば 1 チャンク', (text) => {
      const chunks = toChunks([segment(text)], { characters: 6, overlap: 2 });

      expect(texts(chunks)).toEqual([text]);
      expect(chunks[0]?.ordinal).toBe(0);
    });

    it('F-002/AC-18 前のチャンクに丸ごと含まれるだけの、最後のチャンクは作らない', () => {
      // The third window would be "ij", which the second one already ends with.
      expect(texts(toChunks([segment('abcdefghij')], { characters: 6, overlap: 2 }))).toEqual(['abcdef', 'efghij']);
    });

    it('F-002/AC-18 挟んだ改行も 1 字に数える', () => {
      expect(texts(toChunks([segment('abc'), segment('def')], { characters: 4, overlap: 0 }))).toEqual(['abc\n', 'def']);
    });

    it('F-002/AC-18 空の segments からはチャンクを作らない', () => {
      expect(toChunks([], WIDE)).toEqual([]);
    });

    it.each([
      ['空文字', ['']],
      ['半角の空白', ['   ']],
      ['改行とタブ', ['\n\t']],
      ['全角の空白', ['\u3000']],
      ['空白だけの segment が 2 つ', [' ', '  ']],
    ] as ReadonlyArray<readonly [string, readonly string[]]>)(
      'F-002/AC-18 空白だけの text からはチャンクを作らない(%s)',
      (_label, values) => {
        expect(toChunks(values.map((text) => segment(text, line(1))), WIDE)).toEqual([]);
      },
    );

    it('F-002/AC-18 字数はコードポイントで数え、サロゲートペアの文字を途中で切らない', () => {
      const chunks = toChunks([segment('𠮷𩸽😀a𠮷b😀')], { characters: 3, overlap: 1 });

      expect(texts(chunks)).toEqual(['𠮷𩸽😀', '😀a𠮷', '𠮷b😀']);
      for (const chunk of chunks) expect(chunk.text).not.toMatch(/\p{Cs}/u); // no lone surrogate
    });
  });

  describe('[2] すべての文字が入る', () => {
    const source = Array.from({ length: 137 }, (_, index) => String.fromCodePoint(0x4e00 + index)).join('');

    it.each([
      [10, 3],
      [10, 0],
      [10, 9],
      [7, 2],
      [136, 20],
      [137, 20],
      [138, 20],
      [1, 0],
    ])('F-002/AC-18 重なりを除いてつなぎ直すと元に戻り、隣り合うチャンクの重なりが指定どおり(%d 字・重なり %d 字)', (characters, overlap) => {
      const chunks = toChunks([segment(source.slice(0, 60)), segment(source.slice(60))], { characters, overlap });

      expect(rejoin(chunks, overlap)).toBe(`${source.slice(0, 60)}\n${source.slice(60)}`);
      chunks.forEach((chunk, index) => {
        const points = [...chunk.text];
        expect(points.length).toBeLessThanOrEqual(characters);
        const next = chunks[index + 1];
        if (next === undefined) return;
        expect(points).toHaveLength(characters);
        expect([...next.text].slice(0, overlap)).toEqual(points.slice(characters - overlap));
      });
    });
  });

  describe('[3] 位置', () => {
    it('F-002/AC-18 チャンクの文字に少しでも掛かる segment の position を、読む順に並べる', () => {
      // "aaaa\nbbbb\ncccc" → [0,6) "aaaa\nb", [4,10) "\nbbbb\n", [8,14) "b\ncccc"
      const chunks = toChunks([segment('aaaa', line(1)), segment('bbbb', line(2)), segment('cccc', line(3))], {
        characters: 6,
        overlap: 2,
      });

      expect(texts(chunks)).toEqual(['aaaa\nb', '\nbbbb\n', 'b\ncccc']);
      expect(chunks.map((chunk) => chunk.positions)).toEqual([[line(1), line(2)], [line(2)], [line(2), line(3)]]);
    });

    it('F-002/AC-18 読む順が位置の順と違っても、読む順のまま並べる', () => {
      const chunks = toChunks([segment('右', line(9)), segment('左', line(2)), segment('下', line(5))], WIDE);

      expect(chunks[0]?.positions).toEqual([line(9), line(2), line(5)]);
    });

    it('F-002/AC-18 1 つの segment が複数のチャンクにまたがれば、どのチャンクにもその position が入る', () => {
      const chunks = toChunks([segment('abcdefghij', line(4))], { characters: 4, overlap: 1 });

      expect(chunks.map((chunk) => chunk.positions)).toEqual([[line(4)], [line(4)], [line(4)]]);
    });

    it('F-002/AC-18 position が null の segment の分は入らない', () => {
      const chunks = toChunks([segment('甲', line(1)), segment('乙'), segment('丙', line(3))], WIDE);

      expect(texts(chunks)).toEqual(['甲\n乙\n丙']);
      expect(chunks[0]?.positions).toEqual([line(1), line(3)]);
    });

    it('F-002/AC-18 すべての position が null なら、positions は空', () => {
      expect(toChunks([segment('甲'), segment('乙')], WIDE)[0]?.positions).toEqual([]);
    });

    it('F-002/AC-18 同じ値の position が続く場合は 1 つにまとめ、離れて現れた分は残す', () => {
      const box = (): Position => ({ kind: 'pdf', page: 2, bbox: [1, 2, 3, 4] });
      const chunks = toChunks(
        [segment('甲', box()), continued('乙', box()), segment('丙', line(1)), segment('丁', box())],
        WIDE,
      );

      expect(chunks[0]?.positions).toEqual([box(), line(1), box()]);
    });

    it('F-002/AC-18 一部の欄だけが違う position は、まとめない', () => {
      const first: Position = { kind: 'pdf', page: 2, bbox: [1, 2, 3, 4] };
      const second: Position = { kind: 'pdf', page: 2, bbox: [1, 2, 3, 5] };

      expect(toChunks([segment('甲', first), segment('乙', second)], WIDE)[0]?.positions).toEqual([first, second]);
    });
  });
});
