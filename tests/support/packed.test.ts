import { describe, expect, it } from 'vitest';
import { pack, unpack } from '../../src/support/packed.js';

describe('pack・unpack', () => {
  it.each([[[]], [{ text: '日本語 😀\n', box: [1.5, -2, null] }], ['']])('%j が元に戻る', (value) => {
    expect(unpack(pack(value))).toEqual(value);
  });

  it('繰り返しの多い値は小さくなる', () => {
    const value = Array.from({ length: 500 }, (_, index) => ({ kind: 'page-box', page: 1, text: `行 ${index}` }));
    expect(pack(value).byteLength).toBeLessThan(JSON.stringify(value).length / 4);
  });
});
