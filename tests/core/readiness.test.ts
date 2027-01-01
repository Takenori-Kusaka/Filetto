import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type { FilettoClient, FilettoClientOptions } from '../../packages/core/src/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;
type Readiness = ReturnType<FilettoClient['createReadiness']>;
type ReadinessState = ReturnType<Readiness['getState']>;
type Answer = Response | Promise<Response>;

const BASE_URL = 'http://localhost:8787';
const INITIAL: ReadinessState = { preparing: false, pending: 0, failed: 0, error: null };
const HOUR_MS = 3_600_000;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const counts = (pending: number, failed = 0, preparing = pending > 0): Response => json(200, { preparing, pending, failed });
const failure = (status: number, code: string): Response => json(status, { error: { code, message: `message for ${code}` } });
const refused = (): Promise<Response> => Promise.reject(new TypeError('fetch failed'));

/** Answers the requests in this order. The last answer repeats. */
function fakeFetch(...answers: ReadonlyArray<() => Answer>): { readonly fetch: FetchLike; readonly calls: string[] } {
  const calls: string[] = [];
  const fetch = async (input: string, init?: { method?: string }): Promise<Response> => {
    const answer = answers[Math.min(calls.length, answers.length - 1)];
    calls.push(`${(init?.method ?? 'GET').toUpperCase()} ${input}`);
    if (answer === undefined) throw new Error('no answer');
    return await answer();
  };
  return { fetch: fetch as FetchLike, calls };
}

const readinessOf = (fetch: FetchLike, options?: { readonly intervalMs?: number }): Readiness => createFilettoClient({ baseUrl: BASE_URL, fetch }).createReadiness(options);

/** setImmediate stays real, so the body of a response can be read while the timers are fake */
async function settle(): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

/** In steps, so that a request sent in one step is answered before the next one */
async function advanceOneHour(): Promise<void> {
  for (let passed = 0; passed < HOUR_MS; passed += 5000) await vi.advanceTimersByTimeAsync(5000);
  await settle();
}

const useFakeTimers = (): void => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
};

describe('見た目を持たないコアの準備の状態(createReadiness)', () => {
  beforeEach(useFakeTimers);

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('取得', () => {
    it('F-007/AC-5 作った直後は初めの状態で、1 時間たっても要求を送らない', async () => {
      const fake = fakeFetch(() => counts(1));
      const readiness = readinessOf(fake.fetch);

      await advanceOneHour();

      expect(readiness.getState()).toEqual(INITIAL);
      expect(fake.calls).toEqual([]);
    });

    it('F-007/AC-5 refresh は GET /api/readiness を 1 回送り、応答を状態へ入れる', async () => {
      const fake = fakeFetch(() => counts(3, 2));
      const readiness = readinessOf(fake.fetch);

      await expect(readiness.refresh()).resolves.toBeUndefined();

      expect(fake.calls).toEqual([`GET ${BASE_URL}/api/readiness`]);
      expect(readiness.getState()).toEqual({ preparing: true, pending: 3, failed: 2, error: null });
    });

    it('F-007/AC-5 遅れて届いた古い応答は、成功も失敗も、新しい応答を上書きせず、取り直しも始めない', async () => {
      const gates = [deferred<Response>(), deferred<Response>()];
      const fake = fakeFetch(...gates.map((gate) => () => gate.promise), () => counts(0, 1));
      const readiness = readinessOf(fake.fetch);
      const old = [readiness.refresh(), readiness.refresh()];

      await readiness.refresh();
      const state = readiness.getState();
      expect(state).toEqual({ ...INITIAL, failed: 1 });
      gates[0]?.resolve(counts(9));
      gates[1]?.resolve(failure(503, 'files-unavailable'));
      await Promise.all(old);

      expect(readiness.getState()).toBe(state);
      await advanceOneHour();
      expect(fake.calls).toHaveLength(3);
    });
  });

  describe('準備中の間の取り直し', () => {
    it.each([
      ['pending が 1 以上', () => counts(1, 0, false)],
      ['preparing が true', () => counts(0, 0, true)],
    ])('F-007/AC-5 %sなら既定の 3 秒ごとに取り直し、0 件になったら 1 時間たっても要求が 1 回も増えない', async (_label, preparing) => {
      const fake = fakeFetch(preparing, preparing, () => counts(0, 4));
      const readiness = readinessOf(fake.fetch);
      await readiness.refresh();

      await advance(2999);
      expect(fake.calls).toHaveLength(1);
      await advance(1);
      expect(fake.calls).toHaveLength(2);
      await advance(2999);
      expect(fake.calls).toHaveLength(2);
      await advance(1);
      expect(fake.calls).toHaveLength(3);
      expect(readiness.getState()).toEqual({ ...INITIAL, failed: 4 });

      await advanceOneHour();
      expect(fake.calls).toHaveLength(3);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('F-007/AC-5 0 件で止まった後に refresh を呼び、準備中が在れば、また取り直しが始まる', async () => {
      const fake = fakeFetch(() => counts(0), () => counts(2), () => counts(1), () => counts(0));
      const readiness = readinessOf(fake.fetch);
      await readiness.refresh();
      await advanceOneHour();
      expect(fake.calls).toHaveLength(1);

      await readiness.refresh();
      await advance(3000);
      expect(readiness.getState().pending).toBe(1);
      await advance(3000);
      expect(readiness.getState()).toEqual(INITIAL);
      await advanceOneHour();
      expect(fake.calls).toHaveLength(4);
    });

    it.each([
      [1000, 1000],
      [5000, 5000],
      [5001, 5000],
      [60_000, 5000],
    ])('F-007/AC-5 intervalMs が %i なら、%i ミリ秒後に取り直す', async (intervalMs, expected) => {
      const fake = fakeFetch(() => counts(1));
      const readiness = readinessOf(fake.fetch, { intervalMs });
      await readiness.refresh();

      await advance(expected - 1);
      expect(fake.calls).toHaveLength(1);
      await advance(1);
      expect(fake.calls).toHaveLength(2);
      readiness.stop();
    });

    it('F-007/AC-5 間隔は応答を受けてから数え、応答を待つ間は次の要求を送らない', async () => {
      const gate = deferred<Response>();
      const fake = fakeFetch(() => counts(1), () => gate.promise, () => counts(0));
      const readiness = readinessOf(fake.fetch);
      await readiness.refresh();
      await advance(3000);
      await advance(20_000);
      expect(fake.calls).toHaveLength(2);

      gate.resolve(counts(1));
      await settle();
      await advance(2999);
      expect(fake.calls).toHaveLength(2);
      await advance(1);
      expect(fake.calls).toHaveLength(3);
    });

    it('F-007/AC-5 待っている間に refresh を呼ぶと、待ちを取り消してすぐ取り直し、要求の列は 1 つのまま', async () => {
      const fake = fakeFetch(() => counts(1));
      const readiness = readinessOf(fake.fetch);
      await readiness.refresh();
      await advance(2000);

      await readiness.refresh();
      expect(fake.calls).toHaveLength(2);
      // The first wait would have ended here
      await advance(1000);
      expect(fake.calls).toHaveLength(2);
      await advance(2000);
      expect(fake.calls).toHaveLength(3);
      await advance(3000);
      expect(fake.calls).toHaveLength(4);
      readiness.stop();
    });

    it('F-007/AC-5 応答を待つ間に refresh を重ねても、その後の要求の列は 1 つだけ', async () => {
      const fake = fakeFetch(() => counts(1));
      const readiness = readinessOf(fake.fetch);

      await Promise.all([readiness.refresh(), readiness.refresh(), readiness.refresh()]);
      const sent = fake.calls.length;

      await advance(3000);
      expect(fake.calls).toHaveLength(sent + 1);
      await advance(3000);
      expect(fake.calls).toHaveLength(sent + 2);
      readiness.stop();
    });

    it('F-007/AC-5 タイマーは、部品を作った時ではなく、呼ぶ時点の globalThis のものを使う', async () => {
      vi.useRealTimers();
      const fake = fakeFetch(() => counts(1));
      const readiness = readinessOf(fake.fetch);
      useFakeTimers();

      await readiness.refresh();
      expect(vi.getTimerCount()).toBe(1);
      await advance(3000);
      expect(fake.calls).toHaveLength(2);
      readiness.stop();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('取得の失敗', () => {
    const FAILURES: ReadonlyArray<[string, () => Answer, string]> = [
      ['通信の失敗', refused, 'network'],
      ['サーバーの誤り', () => failure(503, 'ingestion-unavailable'), 'ingestion-unavailable'],
      ['JSON でない誤り', () => new Response('Bad Gateway', { status: 502 }), 'invalid-response'],
      ['JSON でない成功', () => new Response('ok'), 'invalid-response'],
      ['本文が null', () => json(200, null), 'invalid-response'],
      ['空の本文', () => json(200, {}), 'invalid-response'],
      ['preparing が真偽値でない', () => json(200, { preparing: 'true', pending: 1, failed: 0 }), 'invalid-response'],
      ['pending が数でない', () => json(200, { preparing: true, pending: '1', failed: 0 }), 'invalid-response'],
      ['failed が無い', () => json(200, { preparing: true, pending: 1 }), 'invalid-response'],
    ];

    it.each(FAILURES)('F-007/AC-6 %sでは例外を投げず、誤りのコードを持ち、直前の値を保って取り直しを続け、成功したら error が null に戻る', async (_label, answer, code) => {
      const fake = fakeFetch(() => counts(2, 1), answer, answer, () => counts(0, 3));
      const readiness = readinessOf(fake.fetch);
      await readiness.refresh();

      await expect(readiness.refresh()).resolves.toBeUndefined();
      expect(readiness.getState()).toEqual({ preparing: true, pending: 2, failed: 1, error: { code } });

      await advance(2999);
      expect(fake.calls).toHaveLength(2);
      await advance(1);
      expect(fake.calls).toHaveLength(3);
      expect(readiness.getState()).toEqual({ preparing: true, pending: 2, failed: 1, error: { code } });
      await advance(3000);
      expect(readiness.getState()).toEqual({ ...INITIAL, failed: 3 });
      await advanceOneHour();
      expect(fake.calls).toHaveLength(4);
    });

    it.each([
      ['preparing だけが true', () => counts(0, 0, true)],
      ['pending だけが 1 以上', () => counts(1, 0, false)],
    ])('F-007/AC-6 直前が%sでも、失敗の後に取り直しを続ける', async (_label, before) => {
      const fake = fakeFetch(before, refused);
      const readiness = readinessOf(fake.fetch);
      await readiness.refresh();
      await advance(3000);
      await advance(3000);
      expect(fake.calls).toHaveLength(3);
      readiness.stop();
    });

    it.each<[string, ReadonlyArray<() => Answer>]>([
      ['初めの取得', []],
      ['0 件の後の取得', [() => counts(0, 2)]],
    ])('F-007/AC-5 F-007/AC-6 %sが失敗したら、誤りを持つだけで、1 時間たっても取り直さない', async (_label, before) => {
      const fake = fakeFetch(...before, refused);
      const readiness = readinessOf(fake.fetch);
      for (let count = 0; count <= before.length; count += 1) await readiness.refresh();

      expect(readiness.getState()).toEqual({ ...INITIAL, failed: before.length * 2, error: { code: 'network' } });
      await advanceOneHour();
      expect(fake.calls).toHaveLength(before.length + 1);
    });

    it('F-007/AC-6 準備の状態を取得できない間も、一覧の表示とファイルの操作を続けられる', async () => {
      const fetch = (async (input: string) => {
        const { pathname } = new URL(input);
        if (pathname === '/api/readiness') return failure(503, 'ingestion-unavailable');
        if (pathname === '/api/files') return json(200, { path: 'docs', entries: [] });
        return json(201, { path: 'docs/new' });
      }) as FetchLike;
      const client = createFilettoClient({ baseUrl: BASE_URL, fetch });
      const browser = client.createFileBrowser();
      const operations = client.createFileOperations();
      const readiness = client.createReadiness();
      await browser.navigate('docs');
      const listed = browser.getState();

      await readiness.refresh();

      expect(readiness.getState().error).toEqual({ code: 'ingestion-unavailable' });
      expect(browser.getState()).toBe(listed);
      await browser.refresh();
      await operations.createFolder('docs/new');
      expect(browser.getState()).toMatchObject({ path: 'docs', error: null });
      expect(operations.getState().items).toMatchObject([{ status: 'done', error: null }]);
    });
  });

  describe('stop', () => {
    it('F-007/AC-5 待っている間に stop を呼ぶと、自分では要求を送らず、値は残る。refresh を呼べばまた始まる', async () => {
      const fake = fakeFetch(() => counts(1));
      const readiness = readinessOf(fake.fetch);
      await readiness.refresh();
      const state = readiness.getState();

      readiness.stop();
      await advanceOneHour();
      expect(fake.calls).toHaveLength(1);
      expect(readiness.getState()).toBe(state);

      await readiness.refresh();
      await advance(3000);
      expect(fake.calls).toHaveLength(3);
      readiness.stop();
    });

    it.each([
      ['成功', () => counts(5)],
      ['失敗', () => failure(503, 'files-unavailable')],
    ])('F-007/AC-5 stop の後に届いた応答(%s)は状態へ入れず、取り直しも始めない', async (_label, answer) => {
      const gate = deferred<Response>();
      const fake = fakeFetch(() => counts(1), () => gate.promise);
      const readiness = readinessOf(fake.fetch);
      await readiness.refresh();
      const state = readiness.getState();
      const pending = readiness.refresh();
      await settle();

      readiness.stop();
      gate.resolve(answer());
      await pending;

      expect(readiness.getState()).toBe(state);
      await advanceOneHour();
      expect(fake.calls).toHaveLength(2);
    });

    it('F-007/AC-5 stop の前の要求の応答は、その後に始めた refresh の値を上書きしない', async () => {
      const gate = deferred<Response>();
      const fake = fakeFetch(() => gate.promise, () => counts(0, 1));
      const readiness = readinessOf(fake.fetch);
      const old = readiness.refresh();
      await settle();
      readiness.stop();

      await readiness.refresh();
      gate.resolve(counts(7));
      await old;

      expect(readiness.getState()).toEqual({ ...INITIAL, failed: 1 });
      await advanceOneHour();
      expect(fake.calls).toHaveLength(2);
    });

    it('F-007/AC-5 何も始めていないときの stop と、2 回目の stop は、何も変えない', () => {
      const fake = fakeFetch(() => counts(1));
      const readiness = readinessOf(fake.fetch);
      const state = readiness.getState();

      readiness.stop();
      readiness.stop();

      expect(readiness.getState()).toBe(state);
      expect(fake.calls).toEqual([]);
    });
  });

  describe('購読', () => {
    it('F-007/AC-5 値が変わった応答ごとに購読者を呼び、値が同じ応答では状態の参照を変えず、購読者も呼ばない', async () => {
      const fake = fakeFetch(() => counts(0), () => counts(2, 1), () => counts(2, 1), () => counts(1, 1), () => counts(1, 2), () => counts(0, 2));
      const readiness = readinessOf(fake.fetch);
      const initial = readiness.getState();
      const seen: ReadinessState[] = [];
      readiness.subscribe((state: ReadinessState) => seen.push(state));

      await readiness.refresh();
      expect(readiness.getState()).toBe(initial);
      expect(seen).toEqual([]);

      await readiness.refresh();
      const second = readiness.getState();
      await advance(3000);
      expect(fake.calls).toHaveLength(3);
      expect(readiness.getState()).toBe(second);
      expect(seen).toHaveLength(1);

      for (let count = 0; count < 3; count += 1) await advance(3000);
      expect(fake.calls).toHaveLength(6);
      expect(seen.map(({ pending, failed }) => [pending, failed])).toEqual([[2, 1], [1, 1], [1, 2], [0, 2]]);
      expect(seen.at(-1)).toBe(readiness.getState());
      expect(initial).toEqual(INITIAL);
    });

    it('F-007/AC-6 同じ誤りが続く間は、状態の参照を変えず、購読者も呼ばない', async () => {
      const readiness = readinessOf(fakeFetch(() => failure(503, 'files-unavailable')).fetch);
      await readiness.refresh();
      const state = readiness.getState();
      const listener = vi.fn();
      readiness.subscribe(listener);

      await readiness.refresh();

      expect(readiness.getState()).toBe(state);
      expect(listener).not.toHaveBeenCalled();
    });

    it('F-007/AC-5 購読を解除した後は呼ばず、ほかの購読者は呼び続ける', async () => {
      const readiness = readinessOf(fakeFetch(() => counts(0, 1)).fetch);
      const removed = vi.fn();
      const kept = vi.fn();
      const unsubscribe = readiness.subscribe(removed);
      readiness.subscribe(kept);
      unsubscribe();

      await readiness.refresh();

      expect(removed).not.toHaveBeenCalled();
      expect(kept).toHaveBeenCalledOnce();
    });
  });
});
