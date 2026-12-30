import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type { FilettoClient, FilettoClientOptions } from '../../packages/core/src/index.js';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;
type Answer = Response | Promise<Response>;

const BASE_URL = 'http://localhost:8787';
const SERVER_TIMEOUT_MS = 60_000;

/** Every byte value once: any decoding as text on the way would change it */
const ALL_BYTES = Uint8Array.from({ length: 256 }, (_, index) => index);

function clientOf(answer: () => Answer, baseUrl = BASE_URL): { client: FilettoClient; calls: { input: string; method: string }[] } {
  const calls: { input: string; method: string }[] = [];
  const fetch: FetchLike = async (input, init) => {
    calls.push({ input, method: init?.method ?? 'GET' });
    return await answer();
  };
  return { client: createFilettoClient({ baseUrl, fetch }), calls };
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const failed = (code: string) => ({ content: null, error: { code } });

/** Fails the test if there is no content */
async function bytesOf(result: Awaited<ReturnType<FilettoClient['fetchContent']>>): Promise<Buffer> {
  expect(result.error).toBeNull();
  if (result.content === null) throw new Error('the content must not be null');
  return Buffer.from(await result.content.arrayBuffer());
}

/** The first part of the body arrives, and then the connection breaks */
function broken(): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) controller.error(new TypeError('terminated'));
      else controller.enqueue(ALL_BYTES);
      sent = true;
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
}

describe('見た目を持たないコアの内容の取得(fetchContent)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['全種類のバイト', 'application/octet-stream', ALL_BYTES],
    ['誤りの応答と同じ形の JSON', 'application/json', new TextEncoder().encode('{"error":{"code":"not-found"}}')],
    ['空の内容', 'image/png', new Uint8Array()],
  ])('DF-003 成功なら、%s(%s)を 1 バイトも変えずに、応答の Content-Type を type に持つ Blob で返す', async (_label, type, bytes) => {
    const { client } = clientOf(() => new Response(bytes, { headers: { 'content-type': type } }));

    const result = await client.fetchContent(`${BASE_URL}/api/documents/a/content`);

    expect(await bytesOf(result)).toEqual(Buffer.from(bytes));
    expect(result.content).toBeInstanceOf(Blob);
    expect(result.content?.type).toBe(type);
  });

  const failures: ReadonlyArray<[string, () => Answer, string]> = [
    ['409 と誤りのコード', () => json(409, { error: { code: 'changed', message: 'm' } }), 'changed'],
    ['JSON でない 502', () => new Response('Bad Gateway', { status: 502 }), 'invalid-response'],
    ['コードの無い JSON の 500', () => json(500, { error: {} }), 'invalid-response'],
    ['接続の失敗', () => Promise.reject(new TypeError('fetch failed')), 'network'],
    ['本文の途中での失敗', broken, 'network'],
  ];

  it.each(failures)('DF-003 %sなら、例外を投げず、content を null にして誤りのコードを返す', async (_label, answer, code) => {
    const { client } = clientOf(answer);

    await expect(client.fetchContent(`${BASE_URL}/api/documents/a/content`)).resolves.toEqual(failed(code));
  });

  it.each([
    ['', ''],
    ['/', ''],
    ['/filetto', '/filetto'],
    ['/filetto/', '/filetto'],
    [BASE_URL, BASE_URL],
    [`${BASE_URL}/`, BASE_URL],
    [`${BASE_URL}/filetto`, `${BASE_URL}/filetto`],
  ])('DF-003 baseUrl が %j でも、その /api/ の下の URL を、そのまま 1 回だけ GET する', async (baseUrl, base) => {
    const { client, calls } = clientOf(() => new Response(ALL_BYTES), baseUrl);
    // '..' in the query does not move the path
    const url = `${base}/api/versions/v%2F1?path=${encodeURIComponent('docs/../新 規&1.txt')}`;

    expect(await bytesOf(await client.fetchContent(url))).toEqual(Buffer.from(ALL_BYTES));

    expect(calls).toEqual([{ input: url, method: 'GET' }]);
  });

  const refused: ReadonlyArray<[string, readonly string[]]> = [
    [
      BASE_URL,
      [
        '',
        '/api/files',
        'https://evil.example/api/files',
        'http://localhost:8787.evil.example/api/files',
        'http://localhost:8787@evil.example/api/files',
        'http://localhost:87871/api/files',
        'https://localhost:8787/api/files',
        `${BASE_URL}/apix/files`,
        `${BASE_URL}/other`,
        `${BASE_URL}/api/../other`,
        `${BASE_URL}/api/files/../../other`,
        `${BASE_URL}/api/%2e%2e/other`,
        `${BASE_URL}/api/.%2E/other`,
        // The URL parser reads '\' as '/', and drops tabs and line breaks
        `${BASE_URL}/api/..\\other`,
        `${BASE_URL}/api/.\t./other`,
      ],
    ],
    ['', ['//evil.example/api/files', 'https://evil.example/api/files', 'api/files', '/apix/files', '/api/../other', '/api/%2e%2e/other']],
    ['/filetto', ['/api/files', '/filetto-other/api/files', '//evil.example/filetto/api/files', 'https://evil.example/filetto/api/files', '/filetto/api/../../api/files', '/filetto/api/%2E%2e/other']],
  ];
  // The trailing slash must not open anything either
  const refusals = refused.flatMap(([baseUrl, urls]) => [baseUrl, `${baseUrl}/`].flatMap((given) => urls.map((url) => [given, url] as const)));

  it.each(refusals)('DF-003 baseUrl が %j のとき、/api/ の外の URL %j は、要求を 1 回も送らずに invalid-request にする', async (baseUrl, url) => {
    const { client, calls } = clientOf(() => new Response(ALL_BYTES), baseUrl);

    await expect(client.fetchContent(url)).resolves.toEqual(failed('invalid-request'));

    expect(calls).toEqual([]);
  });

  it('DF-003 fetch を渡していなければ、作った時点ではなく、呼ぶ時点の globalThis.fetch を使う', async () => {
    const before = vi.fn(async () => new Response('before'));
    const after = vi.fn(async () => new Response('after'));
    vi.stubGlobal('fetch', before);
    const client = createFilettoClient({ baseUrl: BASE_URL });
    vi.stubGlobal('fetch', after);

    const result = await client.fetchContent(`${BASE_URL}/api/documents/a/content`);

    expect((await bytesOf(result)).toString()).toBe('after');
    expect(before).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledTimes(1);
  });

  describe('認可(JWT)を適用した実物のサーバーへつなぐ', () => {
    const NOW = new Date('2031-05-06T07:08:09.000Z');
    const INSIDE = '営業/新 規&1.txt';
    const OUTSIDE = '経理/x.txt';
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    /** Not valid as UTF-8 */
    const content = (text: string): Buffer => Buffer.concat([Buffer.from(`${text} `), ALL_BYTES]);
    const old = content('insideword first');

    let tempRoot: string;
    let running: Running | undefined;

    function token(scope: string): string {
      const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
      const claims = { iss: 'issuer', aud: 'filetto', exp: NOW.getTime() / 1000 + 600, sub: 'someone', 'https://filetto.example/claims': { sub_kind: 'human', scope: [scope] } };
      const data = `${encode({ alg: 'EdDSA', kid: 'k' })}.${encode(claims)}`;
      return `${data}.${crypto.sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
    }

    /** What an application does: its own fetch adds the JWT. Without a scope, it adds none */
    function connect(scope?: string): FilettoClient {
      const fetch: FetchLike = async (input, init) => {
        if (running === undefined) throw new Error('the server is not running');
        const headers = { ...init?.headers, ...(scope === undefined ? {} : { authorization: `Bearer ${token(scope)}` }) };
        return await running.handle(new Request(input, { ...init, headers }));
      };
      return createFilettoClient({ baseUrl: 'http://localhost', fetch });
    }

    function put(relativePath: string, bytes: Uint8Array, modifiedAt: string): void {
      const target = path.join(tempRoot, 'source', relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
      fs.utimesSync(target, new Date(modifiedAt), new Date(modifiedAt));
    }

    async function run(): Promise<void> {
      const stderr: string[] = [];
      const result = await start({
        env: {
          FILETTO_SOURCE_PATH: path.join(tempRoot, 'source'),
          FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
          FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
          FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
          FILETTO_AUTH: 'on',
          FILETTO_AUTH_PUBLIC_KEYS_PATH: path.join(tempRoot, 'keys.json'),
          FILETTO_AUTH_ISSUER: 'issuer',
          FILETTO_AUTH_AUDIENCE: 'filetto',
          FILETTO_AUTH_POLICY_PATH: path.join(tempRoot, 'policy.json'),
        },
        stderr: { write: (text: string) => stderr.push(text) },
        listen: false,
        clock: () => NOW,
        ingestion: {
          scanIntervalMs: 3_600_000,
          parts: {
            openExtractor: () => ({
              versions: { extractor: 'fake 1' },
              extract: async (input) => ({
                status: 'ok',
                segments: [{ text: Buffer.from(input.content).toString('latin1').split(' ').slice(0, 2).join(' '), position: null }],
                usedOcr: false,
                durationMs: 1,
              }),
              close: async () => undefined,
            }),
            ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
            openTokenizer: async () => ({ versions: { tokenizer: 'words 1' }, tokens: (text) => text.toLowerCase().split(/\s+/).filter((word) => word !== '') }),
          },
        },
      });
      if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
      running = result.running;
      await running.ingestion?.settled();
    }

    /** The URLs that the parts return for one file: the original, and every stored version */
    async function urlsOf(client: FilettoClient, word: string, target: string): Promise<{ original: string; versions: string[] }> {
      const search = client.createDocumentSearch();
      await search.search(word);
      const hit = search.getState().hits.find((candidate) => candidate.files.some((file) => file.path === target));
      if (hit === undefined) throw new Error(`no hit for ${target}: ${JSON.stringify(search.getState())}`);
      const list = client.createVersionList();
      await list.load(target);
      return { original: search.contentUrl({ hit }), versions: list.getState().versions.map((version) => list.getContentUrl(version)) };
    }

    beforeAll(async () => {
      tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-core-content-')));
      fs.writeFileSync(path.join(tempRoot, 'keys.json'), JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k' }] }));
      fs.writeFileSync(path.join(tempRoot, 'policy.json'), JSON.stringify({ version: 'p1', scopes: { everything: [''], sales: ['営業'] } }));
      put(INSIDE, old, '2026-01-02T03:04:05.000Z');
      put(OUTSIDE, content('outsideword only'), '2026-01-02T03:04:05.000Z');
      await run();
      // The scan at the next start stores the changed content as the second version
      await running?.close();
      put(INSIDE, content('insideword second'), '2026-02-03T04:05:06.000Z');
      await run();
    }, SERVER_TIMEOUT_MS);

    afterAll(async () => {
      await running?.close().catch(() => undefined);
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }, SERVER_TIMEOUT_MS);

    it('DF-003 JWT を付ける fetch を渡せば、contentUrl の原本も getContentUrl の以前のバージョンも、ディスクのものと同じ内容で取得できる', async () => {
      const client = connect('sales');
      const urls = await urlsOf(client, 'insideword', INSIDE);
      expect(urls.versions).toHaveLength(2);

      const current = fs.readFileSync(path.join(tempRoot, 'source', INSIDE));
      expect(await bytesOf(await client.fetchContent(urls.original))).toEqual(current);
      const versions = [];
      for (const url of urls.versions) versions.push(await bytesOf(await client.fetchContent(url)));
      expect(versions).toEqual([old, current]);
    });

    it('DF-003 JWT を付けなければ、原本も以前のバージョンも unauthorized になる', async () => {
      const urls = await urlsOf(connect('sales'), 'insideword', INSIDE);
      expect(urls.versions).toHaveLength(2);

      for (const url of [urls.original, ...urls.versions]) {
        await expect(connect().fetchContent(url), url).resolves.toEqual(failed('unauthorized'));
      }
    });

    it('DF-003 範囲の外のファイルは、URL を知っていても、原本も以前のバージョンも取得できない', async () => {
      const everything = connect('everything');
      const urls = await urlsOf(everything, 'outsideword', OUTSIDE);
      expect(urls.versions).toHaveLength(1);

      for (const url of [urls.original, ...urls.versions]) {
        // The URL itself is good
        expect(await bytesOf(await everything.fetchContent(url))).toEqual(content('outsideword only'));
        await expect(connect('sales').fetchContent(url), url).resolves.toEqual(failed('not-found'));
      }
    });
  });
});
