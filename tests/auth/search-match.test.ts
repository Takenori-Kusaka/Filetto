import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

// Every start opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type Json = Record<string, unknown>;
interface SearchBody {
  readonly weak?: boolean;
  readonly hits: readonly { readonly match?: string; readonly files: readonly { readonly path: string }[] }[];
}

const CLAIMS = 'https://filetto.example/claims';
const NOW = new Date('2031-05-06T07:08:09.000Z');
const OLD = new Date('2026-01-02T03:04:05.000Z');
const HOUR = 3_600_000;
const POLICY = { version: 'policy-2031-05', scopes: { everything: [''], sales: ['営業'], nothing: [] } };

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

function scoped(...scope: string[]): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload = { iss: 'issuer', aud: 'filetto', exp: NOW.getTime() / 1000 + 600, sub: 'subject', [CLAIMS]: { sub_kind: 'human', scope } };
  const data = `${encode({ alg: 'EdDSA', kid: 'k' })}.${encode(payload)}`;
  return `${data}.${crypto.sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
}
const ALL = scoped('everything');
const SALES = scoped('sales');
const NOTHING = scoped('nothing');

const INSIDE = '営業/中.txt';
const OUTSIDE = '経理/機密.txt';
/** The similarity of the file outside, by a word of the query. The file inside has a half of it: 0.25, 0.35 and 0.45 */
const SIMILARITY: Readonly<Record<string, number>> = { farword: 0.5, middleword: 0.7, nearword: 0.9 };
const LEVELS = [
  ['farword', { weak: false, hits: [] }],
  ['middleword', { weak: true, hits: [{ match: 'meaning', files: [{ path: INSIDE }] }] }],
  ['nearword', { weak: false, hits: [{ match: 'meaning', files: [{ path: INSIDE }] }] }],
] as const;

describe('認可の適用中の、一致の種類と、見つからないときの判定', () => {
  let root: string;
  let running: Running | undefined;

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-scope-match-')));
    const sourceDir = path.join(root, 'source');
    for (const [name, content] of [[INSIDE, 'apple insideword'], [OUTSIDE, 'apple hushword farword middleword nearword']] as const) {
      const target = path.join(sourceDir, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
      fs.utimesSync(target, OLD, OLD);
    }
    const keys = path.join(root, 'keys.json');
    const policy = path.join(root, 'policy.json');
    fs.writeFileSync(keys, JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k' }] }));
    fs.writeFileSync(policy, JSON.stringify(POLICY));
    const stderr: string[] = [];
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: sourceDir,
        FILETTO_LORE_PATH: path.join(root, 'lore'),
        FILETTO_TRASH_PATH: path.join(root, 'trash'),
        FILETTO_DERIVED_PATH: path.join(root, 'derived'),
        FILETTO_AUTH: 'on',
        FILETTO_AUTH_PUBLIC_KEYS_PATH: keys,
        FILETTO_AUTH_ISSUER: 'issuer',
        FILETTO_AUTH_AUDIENCE: 'filetto',
        FILETTO_AUTH_POLICY_PATH: policy,
      },
      stderr: { write: (text: string) => stderr.push(text) },
      listen: false,
      clock: () => NOW,
      ingestion: {
        scanIntervalMs: HOUR,
        parts: {
          openExtractor: () => ({
            versions: { extractor: 'fake 1' },
            extract: async ({ content }) => ({ status: 'ok', segments: [{ text: Buffer.from(content).toString('utf8'), position: null }], usedOcr: false, durationMs: 1 }),
            close: async () => undefined,
          }),
          ensureModelFiles: async () => ({ status: 'ready', directory: root, downloaded: [] }),
          openEmbedder: () => ({
            dimensions: 2,
            versions: { model: 'fake 1' },
            embedPassages: async (texts) => texts.map((text) => (text.includes('insideword') ? Float32Array.of(0.5, 0) : Float32Array.of(1, 0))),
            embedQuery: async (text) => Float32Array.of(Object.entries(SIMILARITY).find(([word]) => text.includes(word))?.[1] ?? 0.5, 0),
            close: async () => undefined,
          }),
          openTokenizer: async () => ({
            versions: { tokenizer: 'words 1' },
            tokens: (text) =>
              text
                .toLowerCase()
                .split(/[^\p{L}\p{N}]+/u)
                .filter((word) => word !== ''),
          }),
        },
      },
    });
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
    running = result.running;
    await running.ingestion?.settled();
  });

  afterAll(async () => {
    await running?.close().catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function send(jwt: string, target: string, body?: Json): Promise<Json> {
    if (running === undefined) throw new Error('not started');
    const response = await running.handle(
      new Request(`http://localhost${target}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${jwt}`, ...(body === undefined ? {} : { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    const text = await response.text();
    expect(response.status, text).toBe(200);
    if (jwt !== ALL) expect(text).not.toMatch(/経理|機密|hushword/);
    return JSON.parse(text) as Json;
  }

  const WAYS: Readonly<Record<string, (jwt: string, query: string, include: boolean) => Promise<SearchBody>>> = {
    REST: async (jwt, query, include) => (await send(jwt, `/api/search?${new URLSearchParams({ q: query, ...(include ? { include: 'match' } : {}) }).toString()}`)) as unknown as SearchBody,
    MCP: async (jwt, query, include) => {
      const params = { name: 'search_documents', arguments: { query, ...(include ? { include: ['match'] } : {}) } };
      const { result } = (await send(jwt, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params })) as { result?: { isError?: boolean; structuredContent: SearchBody } };
      expect(result?.isError ?? false, JSON.stringify(result)).toBe(false);
      return result?.structuredContent as SearchBody;
    },
  };
  const pathsOf = (body: SearchBody): string[] => body.hits.flatMap((hit) => hit.files.map((file) => file.path)).sort();

  describe.each(Object.entries(WAYS))('%s', (_name, search) => {
    it.each(LEVELS)('F-007/AC-10 F-007/AC-11 F-007/AC-12 検索語のすべての言葉が範囲の外に在っても、どこにも無い言葉の検索と同じ応答になる(%s)', async (level, expected) => {
      for (const include of [true, false]) {
        const nowhere = await search(SALES, `apple nowhereword ${level}`, include);
        expect(await search(SALES, `apple hushword ${level}`, include)).toEqual(nowhere);
        expect(pathsOf(nowhere)).toEqual(level === 'farword' ? [] : [INSIDE]);
        if (include) expect(nowhere).toMatchObject(expected);
      }

      // The words are really there: a token that may see everything gets the match
      const all = await search(ALL, `apple hushword ${level}`, true);
      expect(all.weak).toBe(false);
      expect(all.hits.find((hit) => hit.files[0]?.path === OUTSIDE)?.match).toBe('words');
    });

    it('F-007/AC-11 F-007/AC-12 最高値は、範囲の中のチャンクだけで決まる', async () => {
      // 0.5 and 0.7 with the file outside, 0.25 and 0.35 without it. Both files have "apple", so that a word is there in either scope
      for (const level of ['farword', 'middleword']) {
        const all = await search(ALL, `apple nowhereword ${level}`, true);
        expect(all.weak, level).toBe(false);
        expect(pathsOf(all), level).toContain(OUTSIDE);
      }
      expect(await search(SALES, 'apple nowhereword farword', true)).toMatchObject({ weak: false, hits: [] });
      expect(await search(SALES, 'apple nowhereword middleword', true)).toMatchObject({ weak: true, hits: [{ match: 'meaning', files: [{ path: INSIDE }] }] });
    });

    it('F-007/AC-12 範囲の外の文書にだけ在る言葉は、在ると数えず、どこにも無い言葉と同じ応答になる', async () => {
      // 0.35 in the scope: no word of the query is in the file inside
      for (const include of [true, false]) {
        const outside = await search(SALES, 'hushword middleword', include);
        expect(outside.hits).toEqual([]);
        if (include) expect(outside.weak).toBe(false);
        expect(outside).toEqual(await search(SALES, 'nowhereword middleword', include));
      }
      // 0.45 in the scope: the words do not matter
      expect(await search(SALES, 'hushword nearword', true)).toMatchObject({ weak: false, hits: [{ match: 'meaning', files: [{ path: INSIDE }] }] });
      // The words are really there
      const all = await search(ALL, 'hushword middleword', true);
      expect(all.hits.find((hit) => hit.files[0]?.path === OUTSIDE)?.match).toBe('words');
    });

    it('F-007/AC-10 範囲の中に一致する言葉が在れば、類似度が低くても「言葉が一致」で返す', async () => {
      expect(await search(SALES, 'apple insideword', true)).toMatchObject({ weak: false, hits: [{ match: 'words', files: [{ path: INSIDE }] }] });
    });

    it('F-007/AC-11 範囲が空なら、どの言葉でも同じ 0 件の応答になる', async () => {
      const nowhere = await search(NOTHING, 'nowhereword', true);
      expect(nowhere).toMatchObject({ weak: false, hits: [] });
      for (const query of ['apple insideword', 'apple hushword', 'apple middleword']) expect(await search(NOTHING, query, true), query).toEqual(nowhere);
    });
  });
});
