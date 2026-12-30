import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/index.js';
import { openFileKeys } from '../../src/files/index.js';
import type { FileKeys } from '../../src/files/index.js';
import type { IngestionParts } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { start } from '../../src/server/index.js';
import type { Running, StartOptions } from '../../src/server/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

// Some tests open the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

interface Entry {
  readonly path: string;
  readonly kind: string;
  readonly id?: string;
}

const listUrl = (folder: string): string => `/api/files?path=${encodeURIComponent(folder)}`;

async function entriesOf(response: Response): Promise<Entry[]> {
  expect(response.status).toBe(200);
  return ((await response.json()) as { entries: Entry[] }).entries;
}

describe('GET /api/files の項目の ID', () => {
  let tempRoot: string;
  let sourceDir: string;

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-files-id-')));
    sourceDir = path.join(tempRoot, 'source');
    for (const file of ['a.txt', 'same.txt', '営業/b.txt', '営業/子/c.txt', '経理/x.txt']) {
      fs.mkdirSync(path.dirname(path.join(sourceDir, file)), { recursive: true });
      fs.writeFileSync(path.join(sourceDir, file), 'apple');
      // Finished long before the scan
      fs.utimesSync(path.join(sourceDir, file), new Date('2026-01-02T03:04:05.000Z'), new Date('2026-01-02T03:04:05.000Z'));
    }
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('createApp', () => {
    let ledger: Ledger;
    let fileKeys: FileKeys;
    let source: SourceRoot;

    const list = async (app: Hono, folder = ''): Promise<Entry[]> => await entriesOf(await app.request(listUrl(folder), { headers: { host: 'localhost' } }));

    beforeEach(async () => {
      fs.mkdirSync(path.join(tempRoot, 'ledger'));
      ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
      fileKeys = openFileKeys(ledger);
      source = await openSourceRoot(sourceDir);
    });

    afterEach(() => {
      ledger.close();
    });

    it('(F-006 基準 14) ファイルは、割り当て済みならその ID、まだなら新しい ID を持ち、2 回目も同じ。フォルダーは id のキーを持たない', async () => {
      const app = createApp({ source, fileKeys });
      const known = fileKeys.assign('a.txt');

      const top = await list(app);
      const inner = await list(app, '営業');

      const idIn = (entries: readonly Entry[], target: string): string | undefined => entries.find((entry) => entry.path === target)?.id;
      expect(idIn(top, 'a.txt')).toBe(known);
      expect(idIn(top, 'same.txt')).toEqual(expect.stringMatching(/./));
      expect(idIn(top, 'same.txt')).toBe(fileKeys.find('same.txt'));
      expect(idIn(top, 'same.txt')).not.toBe(known);
      expect(idIn(inner, '営業/b.txt')).toEqual(expect.stringMatching(/./));
      expect(idIn(inner, '営業/b.txt')).toBe(fileKeys.find('営業/b.txt'));
      const folders = [...top, ...inner].filter((entry) => entry.kind === 'directory');
      expect(folders.map((entry) => entry.path).sort()).toEqual(['営業', '営業/子', '経理'].sort());
      for (const folder of folders) expect(folder).not.toHaveProperty('id');
      expect(await list(app)).toEqual(top);
      expect(await list(app, '営業')).toEqual(inner);
    });

    it('(F-006 基準 14) fileKeys を渡していなければ、どの項目も id のキーを持たない', async () => {
      const entries = await list(createApp({ source }));

      expect(entries).toHaveLength(4);
      for (const entry of entries) expect(entry).not.toHaveProperty('id');
    });

    it('(F-006 基準 14) OpenAPI の Entry に、必須でない文字列の id が在る', async () => {
      const response = await createApp({ source, fileKeys }).request('/api/openapi.json', { headers: { host: 'localhost' } });
      const document = (await response.json()) as { components: { schemas: { Entry: { properties: Record<string, unknown>; required: string[] } } } };

      const { properties, required } = document.components.schemas.Entry;
      expect(properties['id']).toMatchObject({ type: 'string' });
      expect(required).toContain('path');
      expect(required).not.toContain('id');
    });
  });

  describe('起動(start)を通して', () => {
    let running: Running | undefined;

    async function boot(env: Record<string, string>, ingestion: NonNullable<StartOptions['ingestion']>): Promise<Running> {
      const result = await start({
        env: {
          FILETTO_SOURCE_PATH: sourceDir,
          FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
          FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
          FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
          ...env,
        },
        stderr: { write: () => true },
        listen: false,
        ingestion,
      });
      if (!result.ok) throw new Error(`the server must start, but the exit code was ${result.exitCode}`);
      running = result.running;
      return result.running;
    }

    beforeEach(() => {
      running = undefined;
    });

    afterEach(async () => {
      await running?.close();
    });

    it('(F-006 基準 14) 一覧の id は、同じ内容のファイルが在っても、検索の応答の同じパスの id と一致する', async () => {
      const parts: IngestionParts = {
        openExtractor: () => ({
          versions: { extractor: 'fake 1' },
          extract: async ({ content }) => ({
            status: 'ok',
            segments: [{ text: Buffer.from(content).toString('utf8'), position: { kind: 'order', index: 1 } }],
            usedOcr: false,
            durationMs: 1,
          }),
          close: async () => undefined,
        }),
        ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
        openTokenizer: async () => ({ versions: { tokenizer: 'words 1' }, tokens: (text) => text.split(' ') }),
      };
      const server = await boot({}, { parts, scanIntervalMs: 3_600_000 });
      await server.ingestion?.settled();
      const get = (target: string): Promise<Response> => server.handle(new Request(`http://localhost${target}`));

      const response = await get('/api/search?q=apple');
      expect(response.status).toBe(200);
      const { hits } = (await response.json()) as { hits: { files: { id: string; path: string }[] }[] };
      const searched = hits.flatMap((hit) => hit.files.map((file) => [file.path, file.id]));
      expect(searched).toHaveLength(5);
      const listed: Entry[] = [];
      for (const folder of ['', '営業', '営業/子', '経理']) listed.push(...(await entriesOf(await get(listUrl(folder)))));

      const files = listed.filter((entry) => entry.kind === 'file');
      expect(Object.fromEntries(files.map((entry) => [entry.path, entry.id]))).toEqual(Object.fromEntries(searched));
    });

    it('(F-006 基準 14) 認可の適用中も、範囲の中のファイルだけが、範囲の広い利用者と同じ id で見える', async () => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
      const token = (scope: string): string => {
        const claims = { iss: 'issuer', aud: 'filetto', exp: Math.floor(Date.now() / 1000) + 600, sub: 'someone', 'https://filetto.example/claims': { sub_kind: 'human', scope: [scope] } };
        const data = `${encode({ alg: 'EdDSA', kid: 'k' })}.${encode(claims)}`;
        return `${data}.${crypto.sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
      };
      const keys = path.join(tempRoot, 'keys.json');
      const policy = path.join(tempRoot, 'policy.json');
      fs.writeFileSync(keys, JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k' }] }));
      fs.writeFileSync(policy, JSON.stringify({ version: 'v1', scopes: { everything: [''], sales: ['営業'] } }));
      const server = await boot(
        {
          FILETTO_AUTH: 'on',
          FILETTO_AUTH_PUBLIC_KEYS_PATH: keys,
          FILETTO_AUTH_ISSUER: 'issuer',
          FILETTO_AUTH_AUDIENCE: 'filetto',
          FILETTO_AUTH_POLICY_PATH: policy,
        },
        false,
      );
      const get = (scope: string, folder: string): Promise<Response> =>
        server.handle(new Request(`http://localhost${listUrl(folder)}`, { headers: { authorization: `Bearer ${token(scope)}` } }));

      const top = await entriesOf(await get('sales', ''));
      expect(top.map((entry) => entry.path)).toEqual(['営業']);
      expect(top[0]).not.toHaveProperty('id');
      const inner = await entriesOf(await get('sales', '営業'));
      expect(inner.find((entry) => entry.path === '営業/b.txt')?.id).toEqual(expect.stringMatching(/./));
      expect(inner).toEqual(await entriesOf(await get('everything', '営業')));

      const outside = await get('sales', '経理');
      const missing = await get('sales', '無い');
      expect([outside.status, await outside.text()]).toEqual([missing.status, await missing.text()]);
      expect(outside.status).toBe(404);
    });
  });
});
