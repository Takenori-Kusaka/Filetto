import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

// The start opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const NOW = new Date('2031-05-06T07:08:09.000Z');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

function token(scope: string): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { iss: 'issuer', aud: 'filetto', exp: NOW.getTime() / 1000 + 600, sub: 'someone', 'https://filetto.example/claims': { sub_kind: 'human', scope: [scope] } };
  const data = `${encode({ alg: 'EdDSA', kid: 'k' })}.${encode(claims)}`;
  return `${data}.${crypto.sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
}

/** Existing or not, a file or a folder, a similar name, through '..', a parent that would have to be made */
const OUTSIDE = ['経理/x.txt', '経理', '営業部', '機密.txt', '経理/新', '新', '営業部/新', '新機密/深い/新', '営業/../経理/x.txt', '営業\\..\\経理\\新', './経理//新'];

/** What making something can point at has no "not found" inside the scope. So the reference is a copy of a file that does not exist. */
describe('範囲の外を指す作成とアップロード(REST、認可を適用した起動)', () => {
  let root: string;
  let running: Running;

  async function post(scope: string, target: string, type: string, body: BodyInit): Promise<{ status: number; text: string }> {
    const headers = { authorization: `Bearer ${token(scope)}`, 'content-type': type };
    const response = await running.handle(new Request(`http://localhost${target}`, { method: 'POST', headers, body }));
    return { status: response.status, text: await response.text() };
  }
  const postJson = (scope: string, target: string, body: unknown) => post(scope, target, 'application/json', JSON.stringify(body));

  const operations: ReadonlyArray<readonly [string, (scope: string, target: string) => Promise<{ status: number; text: string }>]> = [
    ['POST /api/folders', (scope, target) => postJson(scope, '/api/folders', { path: target })],
    ['POST /api/files/content', (scope, target) => post(scope, `/api/files/content?path=${encodeURIComponent(target)}`, 'application/octet-stream', Uint8Array.from([0, 255, 10]))],
  ];

  /** Every file and folder of the source, with the contents */
  function disk(): string[] {
    return fs
      .readdirSync(path.join(root, 'source'), { recursive: true, withFileTypes: true })
      .map((entry) => {
        const target = path.join(entry.parentPath, entry.name);
        return `${target} ${entry.isFile() ? fs.readFileSync(target, 'hex') : 'directory'}`;
      })
      .sort();
  }

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-scope-create-http-')));
    for (const file of ['営業/a.txt', '営業部/a.txt', '経理/x.txt', '機密.txt']) {
      const target = path.join(root, 'source', file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, `content of ${file}`);
    }
    const keys = path.join(root, 'keys.json');
    const policy = path.join(root, 'policy.json');
    fs.writeFileSync(keys, JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k' }] }));
    fs.writeFileSync(policy, JSON.stringify({ version: 'v1', scopes: { everything: [''], sales: ['営業'] } }));
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: path.join(root, 'source'),
        FILETTO_LORE_PATH: path.join(root, 'lore'),
        FILETTO_TRASH_PATH: path.join(root, 'trash'),
        FILETTO_DERIVED_PATH: path.join(root, 'derived'),
        FILETTO_AUTH: 'on',
        FILETTO_AUTH_PUBLIC_KEYS_PATH: keys,
        FILETTO_AUTH_ISSUER: 'issuer',
        FILETTO_AUTH_AUDIENCE: 'filetto',
        FILETTO_AUTH_POLICY_PATH: policy,
      },
      stderr: { write: () => true },
      listen: false,
      clock: () => NOW,
      ingestion: false,
    });
    if (!result.ok) throw new Error(`the server must start, but the exit code was ${result.exitCode}`);
    running = result.running;
  });

  afterAll(async () => {
    await running?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each(operations)('(F-006 基準 11) %s は、在るものでも無いものでも、無いファイルを指したときと同じ応答で、ディスクを変えない', async (_name, call) => {
    const missing = await postJson('sales', '/api/files/copy', { from: '営業/無い.txt', to: '営業/新.txt' });
    expect(missing.status, missing.text).toBe(404);
    const before = disk();

    for (const target of OUTSIDE) expect(await call('sales', target), target).toEqual(missing);

    expect(disk()).toEqual(before);
    // The same place can be reached by a token that may see everything
    const name = `経理/届く-${operations.findIndex(([, operation]) => operation === call)}`;
    expect((await call('everything', name)).status).toBe(201);
  });
});
