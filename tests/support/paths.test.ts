import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isWithin } from '../../src/support/paths.js';

const root = path.resolve('source');

describe('isWithin', () => {
  it.each([
    ['同じディレクトリ', root],
    ['直下', path.join(root, 'a.txt')],
    ['深い階層', path.join(root, 'a', 'b', 'c.txt')],
    ['名前が .. で始まるもの', path.join(root, '..notes', 'a.txt')],
    ['名前が ... のもの', path.join(root, '...')],
  ])('%s は中', (_label, inner) => {
    expect(isWithin(inner, root)).toBe(true);
  });

  it.each([
    ['親', path.dirname(root)],
    ['隣', path.join(path.dirname(root), 'other')],
    ['名前が前方一致する隣', `${root}-trash`],
    ['2 つ上', path.resolve(root, '..', '..')],
  ])('%s は外', (_label, inner) => {
    expect(isWithin(inner, root)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('別のドライブは外', () => {
    expect(isWithin('Z:\\source', 'C:\\source')).toBe(false);
  });
});
