import { describe, expect, it } from 'vitest';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type { FilettoClient, FilettoClientOptions } from '../../packages/core/src/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;

const BASE_URL = 'http://localhost:8787';

/** A client whose requests are answered with these bodies, in this order. The last one repeats. */
function clientAnswering(...bodies: readonly object[]): { readonly client: FilettoClient; readonly calls: string[] } {
  const calls: string[] = [];
  const fetch = async (input: string): Promise<Response> => {
    const body = bodies[Math.min(calls.length, bodies.length - 1)];
    calls.push(input);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { client: createFilettoClient({ baseUrl: BASE_URL, fetch: fetch as FetchLike }), calls };
}

const OFF: ReadonlyArray<[string, readonly [] | readonly [object]]> = [
  ['省略', []],
  ['空の指定', [{}]],
  ['false', [{ readiness: false, match: false }]],
];

const FILE = { kind: 'file', size: 1, modifiedAt: '2026-01-01T00:00:00.000Z' };
const ENTRIES = [
  { ...FILE, name: 'ready.txt', path: 'docs/ready.txt', readiness: 'ready' },
  { ...FILE, name: 'pending.txt', path: 'docs/pending.txt', readiness: 'pending' },
  { ...FILE, name: 'failed.bin', path: 'docs/failed.bin', readiness: 'failed', readinessReason: 'unsupported' },
  { ...FILE, name: 'sub', path: 'docs/sub', kind: 'directory', size: 0 },
];

describe('一覧の求める項目(createFileBrowser の readiness)', () => {
  const listing = { path: 'docs', entries: ENTRIES };

  it('F-007/AC-3 true なら、移動も取り直しも、include=readiness の付いた URL で要求する', async () => {
    const { client, calls } = clientAnswering(listing);
    const browser = client.createFileBrowser({ readiness: true });

    await browser.navigate('docs');
    await browser.refresh();
    await browser.navigate('資料 &');

    expect(calls).toEqual(['docs', 'docs', '資料 &'].map((path) => `${BASE_URL}/api/files?path=${encodeURIComponent(path)}&include=readiness`));
  });

  it('F-007/AC-3 応答の readiness と readinessReason が entries にそのまま入り、無い項目には足さない', async () => {
    const { client } = clientAnswering(listing);
    const browser = client.createFileBrowser({ readiness: true });

    await browser.navigate('docs');

    const byName = Object.fromEntries(browser.getState().entries.map((entry) => [entry.name, entry]));
    expect(byName).toEqual(Object.fromEntries(ENTRIES.map((entry) => [entry.name, entry])));
    expect(byName['sub']).not.toHaveProperty('readiness');
    expect(byName['ready.txt']).not.toHaveProperty('readinessReason');
  });

  it.each(OFF)('F-007/AC-3 %sなら、いままでと同じ URL で要求する', async (_label, options) => {
    const { client, calls } = clientAnswering(listing);
    const browser = client.createFileBrowser(...options);

    await browser.navigate('docs');
    await browser.refresh();

    expect(calls).toEqual([`${BASE_URL}/api/files?path=docs`, `${BASE_URL}/api/files?path=docs`]);
  });
});

describe('検索の求める項目(createDocumentSearch の match)', () => {
  const HIT = {
    text: 'excerpt',
    score: 0.5,
    revision: 'rev',
    files: [{ id: 'id-a', name: 'a.txt', path: 'docs/a.txt' }],
    location: { status: 'unknown' },
    notes: [],
  };
  const body = (additions: object = {}): object => ({ mode: 'hybrid', pending: 0, failed: 0, unprocessed: [], hits: [HIT], ...additions });

  it('F-007/AC-10 true なら、いままでの URL の末尾に include=match を付けて要求する', async () => {
    const { client, calls } = clientAnswering(body());

    await client.createDocumentSearch({ match: true }).search('見積 &書');

    expect(calls).toEqual([`${BASE_URL}/api/search?q=${encodeURIComponent('見積 &書')}&include=match`]);
  });

  it.each(OFF)('F-007/AC-10 %sなら、いままでと同じ URL で要求する', async (_label, options) => {
    const { client, calls } = clientAnswering(body());

    await client.createDocumentSearch(...options).search('a');

    expect(calls).toEqual([`${BASE_URL}/api/search?q=a`]);
  });

  it('F-007/AC-10 応答の match が hits にそのまま入り、応答に無い項目には足さない', async () => {
    // The values are opaque to the core
    const hits = [{ ...HIT, match: 'zzq-1' }, { ...HIT, match: 'zzq-2' }, HIT];
    const { client } = clientAnswering(body({ hits }));
    const search = client.createDocumentSearch({ match: true });

    await search.search('a');

    expect(search.getState().hits).toEqual(hits);
    expect(search.getState().hits[2]).not.toHaveProperty('match');
  });

  it('F-007/AC-12 weak は初めは false で、応答ごとに置き換わり、応答に無ければ false', async () => {
    const { client } = clientAnswering(body({ weak: true }), body(), body({ weak: true }), body({ weak: false }));
    const search = client.createDocumentSearch({ match: true });
    expect(search.getState().weak).toBe(false);

    const seen: unknown[] = [];
    for (let count = 0; count < 4; count += 1) {
      await search.search('a');
      seen.push(search.getState().weak);
    }

    expect(seen).toEqual([true, false, true, false]);
  });

  it.each(OFF)('F-007/AC-12 %sなら、応答に weak が在っても、状態に weak の項目は無い', async (_label, options) => {
    const { client } = clientAnswering(body(), body({ weak: true }));
    const search = client.createDocumentSearch(...options);
    expect(search.getState()).not.toHaveProperty('weak');

    await search.search('a');
    expect(search.getState()).not.toHaveProperty('weak');
    await search.search('b');
    expect(search.getState()).not.toHaveProperty('weak');
  });
});
