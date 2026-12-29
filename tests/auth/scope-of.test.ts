import { describe, expect, it } from 'vitest';
import { scopeOf } from '../../src/auth/index.js';

const CLAIMS = 'https://filetto.example/claims';

const policy = {
  version: 'v1',
  scopes: new Map<string, readonly string[]>([
    ['everything', ['']],
    ['sales', ['営業']],
    ['deep', ['部門/東/第一']],
    ['several', ['経理', '部門/西']],
    ['nested', ['営業', '営業/子/孫']],
    ['mixed', ['経理', '']],
    ['nothing', []],
  ]),
};

const of = (...scope: string[]) => scopeOf({ [CLAIMS]: { scope } }, policy);

/** Splits the paths by the answer, so that a failure shows which path is wrong */
const only = (paths: readonly string[], test: (path: string) => boolean): string[] => paths.filter((path) => test(path));

describe('scopeOf(見せる範囲)', () => {
  it('F-003/AC-32 allows は、見せるフォルダそのものと、その中のすべてを見せる', () => {
    const inside = ['営業', '営業/a.txt', '営業/子', '営業/子/孫/b.txt', '営業/営業部'];
    const outside = ['', '経理', '経理/a.txt', 'a.txt'];
    expect(only([...inside, ...outside], of('sales').allows)).toEqual(inside);
  });

  it('F-003/AC-32 allows は、似た名前・末尾や途中が同じ名前のフォルダを取り違えない', () => {
    const similar = ['営業部', '営業部/a.txt', '営業.txt', '営業 ', '営', '営/業', '本社/営業', '本社/営業/a.txt', 'x営業', 'x営業/a.txt', '/営業', './営業', '営業\\a.txt'];
    expect(only(similar, of('sales').allows)).toEqual([]);
    expect(only(['部門', '部門/東', '部門/東/第', '部門/東/第一部', '部門/東/第二', '東/第一', '第一', '部門/東/x.txt', '部門/西/第一'], of('deep').allows)).toEqual([]);
    expect(only(['部門/東/第一', '部門/東/第一/x.txt'], of('deep').allows)).toHaveLength(2);
  });

  it("F-003/AC-32 フォルダ '' は全体を見せる(ほかのフォルダと並んでいても)", () => {
    const paths = ['', 'a.txt', '営業', '部門/東/第一/x.txt', '..notes'];
    for (const name of ['everything', 'mixed']) expect(only(paths, of(name).allows), name).toEqual(paths);
  });

  it('F-003/AC-32 1 つのスコープの複数のフォルダと、複数のスコープを、足し合わせる。知らない名前は何も足さず、何も減らさない', () => {
    const paths = ['営業/a', '経理/a', '部門/西/a', '部門/東/第一/a', '部門/a', '総務/a'];
    expect(only(paths, of('several').allows)).toEqual(['経理/a', '部門/西/a']);
    expect(only(paths, of('sales', 'deep').allows)).toEqual(['営業/a', '部門/東/第一/a']);
    for (const names of [['sales', 'several', 'deep'], ['no-such', 'deep', 'nothing', 'several', 'sales', 'sales']]) {
      expect(only(paths, of(...names).allows), names.join()).toEqual(['営業/a', '経理/a', '部門/西/a', '部門/東/第一/a']);
    }
    expect(only(paths, of('sales', 'everything').allows)).toEqual(paths);
  });

  it('F-003/AC-55 leadsTo は、原本ディレクトリそのものと、見せるフォルダへたどる途中のフォルダだけ', () => {
    const paths = ['', '部門', '部門/東', '部門/東/第一', '部門/東/第一/子', '部門/東/第', '部門/東/第二', '部門/西', '部', '部門x', '東', '営業', '部門/', '部門/東/第一部'];
    expect(only(paths, of('deep').leadsTo)).toEqual(['', '部門', '部門/東']);
    expect(only(paths, of('deep', 'sales').leadsTo)).toEqual(['', '部門', '部門/東']);
    expect(only(paths, of('several').leadsTo)).toEqual(['', '部門']);
    expect(only(['', '営業', '営業/子', '営業/子/孫', '経理'], of('sales').leadsTo)).toEqual(['']);
    // The way to a folder that is inside another one
    expect(only(['営業', '営業/子', '営業/子/孫', '営業/別'], of('nested').leadsTo)).toEqual(['営業', '営業/子']);
    expect(only(['', '営業', '部門'], of('everything').leadsTo)).toEqual(['']);
  });

  it('F-003/AC-32 クレームか scope が無い・形が違う・ポリシーに無い名前のときは、何も見せない(原本ディレクトリそのものは、途中のまま)', () => {
    const claim = (value: unknown): Record<string, unknown> => ({ [CLAIMS]: value });
    const empty: Record<string, Record<string, unknown>> = {
      'no claim': {},
      'claim undefined': claim(undefined),
      'claim null': claim(null),
      'claim as a string': claim('everything'),
      'claim as a number': claim(1),
      'claim as an array': claim(['everything']),
      'no scope': claim({}),
      'scope null': claim({ scope: null }),
      'scope as a string': claim({ scope: 'everything' }),
      'scope as an object': claim({ scope: { 0: 'everything', length: 1 } }),
      'empty scope': claim({ scope: [] }),
      'scope at the top': { scope: ['everything'] },
      'a number after a name': claim({ scope: ['everything', 1] }),
      'null before a name': claim({ scope: [null, 'everything'] }),
      'nested array': claim({ scope: [['everything']] }),
      'unknown name': claim({ scope: ['no-such-scope'] }),
      'names that objects and maps have': claim({ scope: ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'get', 'size'] }),
      'another case or spaces': claim({ scope: ['Everything', ' everything', 'everything ', 'everything sales', ''] }),
      'a folder instead of a name': claim({ scope: ['営業', '/', '*'] }),
      'a scope without folders': claim({ scope: ['nothing'] }),
    };
    const paths = ['', '営業', '営業/a.txt', '部門', '部門/東', 'a.txt', 'undefined', '__proto__'];
    for (const [label, claims] of Object.entries(empty)) {
      const scope = scopeOf(claims, policy);
      expect(only(paths, scope.allows), label).toEqual([]);
      expect(only(paths, scope.leadsTo), label).toEqual(['']);
    }
  });
});
