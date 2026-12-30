import { describe, expect, it } from 'vitest';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type { DocumentSearch } from '../../packages/core/src/index.js';

/** A search whose requests are answered with these additions to the body, in this order */
function searchAnswering(...additions: readonly object[]): DocumentSearch {
  const rest = [...additions];
  const fetch = async (): Promise<Response> => {
    const body = { mode: 'hybrid', pending: 0, failed: 0, unprocessed: [], hits: [], ...rest.shift() };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return createFilettoClient({ baseUrl: 'http://localhost:8787', fetch }).createDocumentSearch();
}

describe('コアの検索の状態の preparing', () => {
  it('DF-001 検索の前は undefined。応答が true なら true になり、次の検索の応答で置き換わる', async () => {
    const search = searchAnswering({ preparing: true }, { preparing: false }, { preparing: true }, {});
    expect(search.getState().preparing).toBeUndefined();

    const seen: unknown[] = [];
    for (let count = 0; count < 4; count += 1) {
      await search.search('zzq');
      seen.push(search.getState().preparing);
    }

    expect(seen).toEqual([true, undefined, true, undefined]);
  });

  it.each([['文字列', 'true'], ['数', 1], ['null', null], ['オブジェクト', {}]])('DF-001 応答の preparing が真偽値でない(%s)なら undefined で、誤りにしない', async (_label, preparing) => {
    const search = searchAnswering({ preparing: true }, { preparing });
    await search.search('first');
    expect(search.getState().preparing).toBe(true);

    await search.search('second');

    expect(search.getState()).toMatchObject({ query: 'second', searched: true, error: null });
    expect(search.getState().preparing).toBeUndefined();
  });
});
