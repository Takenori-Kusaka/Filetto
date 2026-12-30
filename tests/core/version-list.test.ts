import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type { FileVersion, FilettoClientOptions, VersionList, VersionListState } from '../../packages/core/src/index.js';
import { createApp } from '../../src/api/index.js';
import { openFileKeys } from '../../src/files/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { openVersionStore } from '../../src/version/index.js';
import type { VersionStore } from '../../src/version/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;
type Answer = Response | Promise<Response>;

const BASE_URL = 'http://localhost:8787';
const STORE_TIMEOUT_MS = 60_000;

/** Lets already queued callbacks run (no fixed delay). */
async function settle(rounds = 3): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const failure = (status: number, code: string): Response => json(status, { error: { code, message: `message for ${code}` } });

function version(versionId: string): FileVersion {
  return { versionId, savedAt: '2026-01-02T03:04:05.678Z', size: 12, contentHash: 'a'.repeat(64) };
}

const found = (target: string, ...ids: string[]): Response => json(200, { path: target, versions: ids.map(version) });

/** The answers are given in the order of the calls. */
function listOf(answers: ReadonlyArray<() => Answer>, baseUrl = BASE_URL): { list: VersionList; calls: { input: string; method: string }[] } {
  const calls: { input: string; method: string }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const answer = answers[calls.length];
    calls.push({ input, method: init?.method ?? 'GET' });
    if (answer === undefined) throw new Error(`unexpected request: ${input}`);
    return await answer();
  };
  return { list: createFilettoClient({ baseUrl, fetch }).createVersionList(), calls };
}

describe('見た目を持たないコアのバージョンの一覧(createVersionList)', () => {
  it('(F-006 基準 18) 作った直後は空で、要求を送らない', () => {
    const { list, calls } = listOf([]);

    expect(list.getState()).toEqual({ path: null, versions: [], loading: false, error: null });
    expect(calls).toEqual([]);
  });

  it.each([BASE_URL, '/filetto'])('(F-006 基準 18) load は %s の下の /api/versions を 1 回呼び、応答の一覧を順序も値も変えずに持つ', async (baseUrl) => {
    const target = 'docs/新 規&1.txt';
    const { list, calls } = listOf([() => found(target, 'v2', 'v1')], baseUrl);

    await expect(list.load(target)).resolves.toBeUndefined();

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.method).toBe('GET');
    expect(call?.input.startsWith(`${baseUrl}/api/versions?`)).toBe(true);
    expect([...new URL(call?.input ?? '', 'http://base.test').searchParams]).toEqual([['path', target]]);
    expect(list.getState()).toEqual({ path: target, versions: [version('v2'), version('v1')], loading: false, error: null });
  });

  it('(F-006 基準 18) 状態が変わるたびに購読者へ新しい状態を渡し、解除の後は呼ばない', async () => {
    const { list } = listOf([() => found('a', 'v1'), () => found('a', 'v1')]);
    const initial = list.getState();
    expect(list.getState()).toBe(initial);
    const seen: VersionListState[] = [];
    const unsubscribe = list.subscribe((state: VersionListState) => seen.push(state));

    await list.load('a');

    expect(seen[0]?.loading).toBe(true);
    expect(seen.at(-1)).toBe(list.getState());
    expect(seen.at(-1)).not.toBe(initial);
    unsubscribe();
    const count = seen.length;
    await list.load('a');
    expect(seen).toHaveLength(count);
  });

  const failures: ReadonlyArray<[string, () => Answer, string]> = [
    ['404', () => failure(404, 'not-found'), 'not-found'],
    ['503', () => failure(503, 'versions-unavailable'), 'versions-unavailable'],
    ['接続の失敗', () => Promise.reject(new TypeError('fetch failed')), 'network'],
    ['JSON でない応答', () => new Response('Bad Gateway', { status: 502 }), 'invalid-response'],
    ['versions の無い成功', () => json(200, { path: 'a' }), 'invalid-response'],
  ];

  it.each(failures)('(F-006 基準 18) 同じパスの取り直しが %s なら、誤りのコードを持ち、直前の一覧を保つ。次の成功で誤りは消える', async (_label, answer, code) => {
    const { list } = listOf([() => found('a', 'v1'), answer, () => found('a', 'v1', 'v2')]);
    await list.load('a');

    await expect(list.load('a')).resolves.toBeUndefined();
    expect(list.getState()).toEqual({ path: 'a', versions: [version('v1')], loading: false, error: { code } });

    await list.load('a');
    expect(list.getState()).toEqual({ path: 'a', versions: [version('v1'), version('v2')], loading: false, error: null });
  });

  it('(F-006 基準 18) 別のパスの load を始めると一覧を空にし、誤りでも、前のファイルの一覧を出さない', async () => {
    const gate = deferred<Response>();
    const { list } = listOf([() => found('a', 'v1'), () => gate.promise]);
    await list.load('a');

    const pending = list.load('b');
    await settle();
    expect(list.getState()).toMatchObject({ versions: [], loading: true });

    gate.resolve(failure(404, 'not-found'));
    await pending;
    expect(list.getState()).toEqual({ path: 'b', versions: [], loading: false, error: { code: 'not-found' } });
  });

  describe('順番の入れ替わり', () => {
    const late: ReadonlyArray<[string, (gate: Deferred<Response>) => void]> = [
      ['一覧', (gate) => gate.resolve(found('a', 'old'))],
      ['誤り', (gate) => gate.resolve(failure(404, 'not-found'))],
      ['接続の失敗', (gate) => gate.reject(new TypeError('fetch failed'))],
    ];
    const cases = late.flatMap(([label, finish]) => [
      [label, '別のパス', 'b', finish] as const,
      [label, '同じパス', 'a', finish] as const,
    ]);

    it.each(cases)('(F-006 基準 18) 前の load の%sは、後の load(%s)の前に届いても後に届いても、捨てる', async (_label, _which, target, finish) => {
      for (const order of ['after', 'before'] as const) {
        const first = deferred<Response>();
        const second = deferred<Response>();
        const { list } = listOf([() => first.promise, () => second.promise]);
        const done = Promise.all([list.load('a'), list.load(target)]);
        await settle();

        if (order === 'before') {
          finish(first);
          await settle();
          expect(list.getState()).toMatchObject({ versions: [], loading: true, error: null });
        }
        second.resolve(found(target, 'new'));
        await settle();
        if (order === 'after') finish(first);
        await done;

        expect(list.getState(), order).toEqual({ path: target, versions: [version('new')], loading: false, error: null });
      }
    });
  });

  it.each([BASE_URL, '/filetto'])('(F-006 基準 18) getContentUrl は、%s の下の、最後に読み込んだファイルのそのバージョンの URL を返し、要求は送らない', async (baseUrl) => {
    const target = 'docs/新 規&1.txt';
    const { list, calls } = listOf([() => found('before.txt', 'v1'), () => found(target, 'v1')], baseUrl);
    await list.load('before.txt');
    await list.load(target);

    expect(list.getContentUrl(version('v/1 ?'))).toBe(`${baseUrl}/api/versions/${encodeURIComponent('v/1 ?')}?path=${encodeURIComponent(target)}`);
    expect(calls).toHaveLength(2);
  });

  describe('実物の REST API へつなぐ', () => {
    let tempRoot: string;
    let ledger: Ledger | undefined;
    let versions: VersionStore | undefined;

    beforeEach(() => {
      tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-core-versions-')));
      ledger = undefined;
      versions = undefined;
    });

    afterEach(async () => {
      await versions?.close().catch(() => undefined);
      ledger?.close();
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }, STORE_TIMEOUT_MS);

    it(
      '(F-006 基準 18) 保管した 2 つのバージョンが並び、getContentUrl の URL から、それぞれの内容を取れる',
      async () => {
        const target = 'docs/新 規&1.txt';
        fs.mkdirSync(path.join(tempRoot, 'source', 'docs'), { recursive: true });
        fs.mkdirSync(path.join(tempRoot, 'ledger'));
        fs.writeFileSync(path.join(tempRoot, 'source', target), 'second');
        ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
        const fileKeys = openFileKeys(ledger);
        versions = await openVersionStore({ storagePath: path.join(tempRoot, 'store') });
        const contents = ['first', 'second'];
        for (const content of contents) await versions.save(fileKeys.assign(target), Buffer.from(content));
        const app = createApp({ source: await openSourceRoot(path.join(tempRoot, 'source')), fileKeys, versions });
        const fetch = (async (input: string, init?: RequestInit) => await app.fetch(new Request(input, { ...init, headers: { host: 'localhost' } }))) as FetchLike;
        const list = createFilettoClient({ baseUrl: BASE_URL, fetch }).createVersionList();

        await list.load(target);

        expect(list.getState()).toMatchObject({ path: target, error: null, versions: contents.map((content) => ({ size: content.length })) });
        const read = await Promise.all(list.getState().versions.map(async (one) => await (await fetch(list.getContentUrl(one))).text()));
        expect(read).toEqual(contents);
      },
      STORE_TIMEOUT_MS,
    );
  });
});
