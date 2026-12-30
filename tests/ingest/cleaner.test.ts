import { describe, expect, it } from 'vitest';
import { openCleaner } from '../../src/ingest/index.js';
import type { CatalogFile } from '../../src/ingest/index.js';

const hashOf = (digit: string): string => digit.repeat(64);
const A = hashOf('a');
const B = hashOf('b');
const C = hashOf('c');
const D = hashOf('d');

function file(path: string, contentHash: string): CatalogFile {
  return { path, contentHash, size: 1, modifiedAt: '2026-03-01T00:00:00.000Z' };
}

/** Holds content hashes; stands for the derived store, the text index and the vector index. */
class Shelf {
  readonly held: Set<string>;

  constructor(hashes: readonly string[]) {
    this.held = new Set(hashes);
  }

  readonly hashes = (): readonly string[] => [...this.held].sort();
  readonly delete = (contentHash: string): boolean => this.held.delete(contentHash);
  readonly remove = (contentHash: string): boolean => this.held.delete(contentHash);
}

interface World {
  files: CatalogFile[];
  trashed: ReadonlySet<string> | undefined;
  readonly derived: Shelf;
  readonly textIndex: Shelf;
  readonly vectorIndex: Shelf;
}

function world(files: CatalogFile[], trashed: ReadonlySet<string> | undefined, stored: readonly string[]): World {
  return { files, trashed, derived: new Shelf(stored), textIndex: new Shelf(stored), vectorIndex: new Shelf(stored) };
}

function open(target: World, options: { readonly withVectors: boolean } = { withVectors: true }): ReturnType<typeof openCleaner> {
  return openCleaner({
    catalog: { files: () => target.files },
    derived: target.derived,
    textIndex: target.textIndex,
    ...(options.withVectors ? { vectorIndex: target.vectorIndex } : {}),
    trashed: { hashes: async () => target.trashed },
  });
}

describe('使われなくなった派生物の後始末(openCleaner)', () => {
  it('F-002/AC-35 一覧にもゴミ箱にも無い内容の派生物・索引・ベクトルを消し、その hash を昇順で返す', async () => {
    const target = world([file('b.txt', B)], new Set([C]), [D, C, B, A]);

    expect(await open(target).run()).toEqual([A, D]);

    expect(target.derived.hashes()).toEqual([B, C]);
    expect(target.textIndex.hashes()).toEqual([B, C]);
    expect(target.vectorIndex.hashes()).toEqual([B, C]);
  });

  it('F-002/AC-35 消すものが無ければ、空の配列を返し、何も変えない', async () => {
    const target = world([file('a.txt', A)], new Set([B]), [A, B]);

    expect(await open(target).run()).toEqual([]);

    expect(target.derived.hashes()).toEqual([A, B]);
    expect(target.textIndex.hashes()).toEqual([A, B]);
    expect(target.vectorIndex.hashes()).toEqual([A, B]);
  });

  it('F-002/AC-35 同じ内容の写しが 1 つでも在れば残し、最後の 1 つが無くなったら消す', async () => {
    const target = world([file('a.txt', A), file('copy/a.txt', A)], new Set(), [A]);
    const cleaner = open(target);

    target.files = [file('copy/a.txt', A)];
    expect(await cleaner.run()).toEqual([]);
    expect(target.derived.hashes()).toEqual([A]);

    target.files = [];
    expect(await cleaner.run()).toEqual([A]);
    expect(target.derived.hashes()).toEqual([]);
  });

  it('F-002/AC-35 原本からは消えてもゴミ箱に在る間は残し、ゴミ箱からも無くなったら消す', async () => {
    const target = world([], new Set([A]), [A]);
    const cleaner = open(target);

    expect(await cleaner.run()).toEqual([]);
    expect(target.derived.hashes()).toEqual([A]);
    expect(target.textIndex.hashes()).toEqual([A]);

    target.trashed = new Set();
    expect(await cleaner.run()).toEqual([A]);
    expect(target.derived.hashes()).toEqual([]);
    expect(target.textIndex.hashes()).toEqual([]);
  });

  it('F-002/AC-35 ベクトルの索引を渡さなくても、派生物と全文検索の索引を消す', async () => {
    const target = world([], new Set(), [A]);

    expect(await open(target, { withVectors: false }).run()).toEqual([A]);

    expect(target.derived.hashes()).toEqual([]);
    expect(target.textIndex.hashes()).toEqual([]);
  });

  it('F-002/AC-5 ゴミ箱の内容が分からない(undefined)ときは、何も消さない。分かるようになった回で消す', async () => {
    const target = world([file('b.txt', B)], undefined, [A, B]);
    const cleaner = open(target);

    expect(await cleaner.run()).toEqual([]);
    expect(target.derived.hashes()).toEqual([A, B]);
    expect(target.textIndex.hashes()).toEqual([A, B]);
    expect(target.vectorIndex.hashes()).toEqual([A, B]);

    target.trashed = new Set();
    expect(await cleaner.run()).toEqual([A]);
  });

  it.each([
    ['消された', [file('a.txt', A)], []],
    ['復元された', [], [file('a.txt', A)]],
  ])('F-002/AC-5 ゴミ箱の内容を調べている間に%sファイルの派生物は、消さない', async (_name, before, after) => {
    const target = world(before, new Set(), [A]);
    const cleaner = openCleaner({
      catalog: { files: () => target.files },
      derived: target.derived,
      textIndex: target.textIndex,
      trashed: {
        hashes: async () => {
          target.files = after;
          return new Set();
        },
      },
    });

    expect(await cleaner.run()).toEqual([]);
    expect(target.derived.hashes()).toEqual([A]);
    expect(target.textIndex.hashes()).toEqual([A]);
  });
});
