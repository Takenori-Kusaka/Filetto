import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtractionResult } from '../../src/extract/index.js';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

// Every start opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type Json = Record<string, unknown>;

const OLD = new Date('2026-01-02T03:04:05.000Z');
/** Upper limit of every wait. Reached only when the test fails */
const WAIT = { timeout: 15_000, interval: 10 };
/** No second scan happens while a test runs */
const LONG_SCAN_MS = 3_600_000;
const POLICY = { version: 'v1', scopes: { everything: [''], sales: ['営業'], deep: ['部門/東'], nothing: [] } };

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

function token(scope: readonly string[], expiresInSeconds = 600): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { iss: 'issuer', aud: 'filetto', exp: Math.floor(Date.now() / 1000) + expiresInSeconds, sub: 'someone', 'https://filetto.example/claims': { sub_kind: 'human', scope } };
  const data = `${encode({ alg: 'EdDSA', kid: 'k' })}.${encode(claims)}`;
  return `${data}.${crypto.sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
}

const ALL = token(['everything']);
const SALES = token(['sales']);
const DEEP = token(['deep']);
const NOTHING = token(['nothing']);

describe('認可の適用中の準備の状態', () => {
  let tempRoot: string;
  let sourceDir: string;
  let running: Running;
  /** Every document whose content starts with 'hold' waits for it */
  let release: () => void;
  let held: Promise<void>;
  let extracting: string[];

  function put(relativePath: string, content: string): void {
    const target = path.join(sourceDir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.utimesSync(target, OLD, OLD);
  }

  async function boot(): Promise<void> {
    const keys = path.join(tempRoot, 'keys.json');
    const policy = path.join(tempRoot, 'policy.json');
    fs.writeFileSync(keys, JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k' }] }));
    fs.writeFileSync(policy, JSON.stringify(POLICY));
    const stderr: string[] = [];
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: sourceDir,
        FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
        FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
        FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
        FILETTO_AUTH: 'on',
        FILETTO_AUTH_PUBLIC_KEYS_PATH: keys,
        FILETTO_AUTH_ISSUER: 'issuer',
        FILETTO_AUTH_AUDIENCE: 'filetto',
        FILETTO_AUTH_POLICY_PATH: policy,
      },
      stderr: { write: (text: string) => stderr.push(text) },
      listen: false,
      ingestion: {
        scanIntervalMs: LONG_SCAN_MS,
        parts: {
          openExtractor: () => ({
            versions: { extractor: 'fake 1' },
            extract: async ({ name, content }): Promise<ExtractionResult> => {
              const text = name.endsWith('.png') ? 'ocr' : Buffer.from(content).toString('utf8');
              extracting.push(text);
              if (text.startsWith('hold')) await held;
              if (text.startsWith('fail')) return { status: 'failed', reason: 'timeout', message: 'failed on purpose', durationMs: 1 };
              return { status: 'ok', segments: [{ text, position: null }], usedOcr: false, durationMs: 1 };
            },
            close: async () => undefined,
          }),
          ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
          openTokenizer: async () => ({ versions: { tokenizer: 'words 1' }, tokens: (text) => text.split(/\s+/).filter((word) => word !== '') }),
        },
      },
    });
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
    running = result.running;
  }

  async function get(target: string, jwt?: string): Promise<Response> {
    return await running.handle(new Request(`http://localhost${target}`, { headers: jwt === undefined ? {} : { authorization: `Bearer ${jwt}` } }));
  }

  async function ok<T = Json>(target: string, jwt: string): Promise<T> {
    const response = await get(target, jwt);
    const text = await response.text();
    expect(response.status, `${target}: ${text}`).toBe(200);
    return JSON.parse(text) as T;
  }

  /** The numbers of both answers, which must be the same. */
  async function counts(jwt: string): Promise<Json> {
    const body = await ok('/api/readiness', jwt);
    const { preparing, pending, failed } = await ok('/api/search?q=word', jwt);
    expect(body).toEqual({ preparing, pending, failed });
    return body;
  }

  async function upload(target: string, content: string, jwt: string): Promise<void> {
    const response = await running.handle(
      new Request(`http://localhost/api/files/content?${new URLSearchParams({ path: target }).toString()}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/octet-stream' },
        body: content,
      }),
    );
    expect(response.status, await response.text()).toBe(201);
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-readiness-auth-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(sourceDir);
    held = new Promise<void>((resolve) => (release = resolve));
    extracting = [];
  });

  afterEach(async () => {
    release();
    await running.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('F-007/AC-4 件数は、範囲の中のファイルだけを数える', async () => {
    put('営業/a.txt', 'word');
    put('営業/f.txt', 'fail inside');
    put('経理/f1.txt', 'fail outside 1');
    put('経理/f2.txt', 'fail outside 2');
    // A folder whose name begins with the one in the scope
    put('営業部/f.txt', 'fail outside 3');
    put('部門/東/f.txt', 'fail deep');
    put('部門/f.txt', 'fail outside 4');
    // Scanned in the order of the paths, so all of the above are finished when this one is held
    put('鳥/p.txt', 'hold outside');
    put('鳥/営業/p.txt', 'hold outside too');
    await boot();
    await vi.waitFor(() => expect(extracting.some((text) => text.startsWith('hold'))).toBe(true), WAIT);

    expect(await counts(ALL)).toEqual({ preparing: false, pending: 2, failed: 6 });
    expect(await counts(SALES)).toEqual({ preparing: false, pending: 0, failed: 1 });
    expect(await counts(DEEP)).toEqual({ preparing: false, pending: 0, failed: 1 });
    expect(await counts(NOTHING)).toEqual({ preparing: false, pending: 0, failed: 0 });
  });

  it('F-007/AC-1 F-007/AC-4 範囲の外に置かれても 0 のままで、中に置かれたものは応答の時点から数える', async () => {
    put('営業/a.txt', 'word');
    await boot();
    await running.ingestion?.settled();

    await upload('経理/p.txt', 'hold outside', ALL);
    expect(await counts(ALL)).toMatchObject({ pending: 1 });
    expect(await counts(SALES)).toEqual({ preparing: false, pending: 0, failed: 0 });

    await upload('営業/p.txt', 'hold inside', SALES);
    expect(await counts(ALL)).toMatchObject({ pending: 2 });
    expect(await counts(SALES)).toMatchObject({ pending: 1 });
  });

  it('F-007/AC-3 一覧の readiness は、範囲の中のファイルだけに付く。途中のフォルダーには付かない', async () => {
    put('部門/f.txt', 'fail outside');
    put('部門/東/a.txt', 'word');
    put('部門/東/f.txt', 'fail inside');
    await boot();
    await running.ingestion?.settled();
    const list = async (folder: string, jwt: string): Promise<Json[]> =>
      (await ok<{ entries: Json[] }>(`/api/files?${new URLSearchParams({ path: folder, include: 'readiness' }).toString()}`, jwt)).entries;

    for (const folder of ['', '部門']) {
      const entries = await list(folder, DEEP);
      expect(entries.map((entry) => entry['name'])).toEqual([folder === '' ? '部門' : '東']);
      expect(entries[0]).not.toHaveProperty('readiness');
      expect(entries[0]).not.toHaveProperty('readinessReason');
    }
    const inner = await list('部門/東', DEEP);
    expect(inner.map((entry) => [entry['name'], entry['readiness'], entry['readinessReason']])).toEqual([
      ['a.txt', 'ready', undefined],
      ['f.txt', 'failed', 'timeout'],
    ]);
    expect(inner).toEqual(await list('部門/東', ALL));

    // Outside the scope the option tells no more than the plain list does
    const outside = `/api/files?${new URLSearchParams({ path: '部門/f.txt', include: 'readiness' }).toString()}`;
    const missing = `/api/files?${new URLSearchParams({ path: '無い', include: 'readiness' }).toString()}`;
    const answers = [await get(outside, DEEP), await get(missing, DEEP)];
    expect(answers.map((answer) => answer.status)).toEqual([404, 404]);
    expect(await answers[0]?.text()).toBe(await answers[1]?.text());
  });

  it('F-007/AC-4 JWT が無い・無効・期限切れなら、ほかの経路と同じ 401', async () => {
    await boot();

    for (const jwt of [undefined, 'broken', `${ALL.slice(0, -8)}AAAAAAAA`, token(['everything'], -3600)]) {
      const expected = await get('/api/files', jwt);
      expect(expected.status).toBe(401);
      const text = await expected.text();
      for (const target of ['/api/readiness', '/api/files?include=readiness']) {
        const response = await get(target, jwt);
        expect([response.status, await response.text()], target).toEqual([401, text]);
        expect(response.headers.get('www-authenticate'), target).toBe(expected.headers.get('www-authenticate'));
      }
    }
  });
});
