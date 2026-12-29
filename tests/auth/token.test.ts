import * as crypto from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import { start } from '../../src/server/index.js';
import type { Running, StartOptions } from '../../src/server/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

// Every start opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type Json = Record<string, unknown>;
type Env = Record<string, string | undefined>;

const ISSUER = 'https://auth.example/realm';
const AUDIENCE = 'filetto-api';
const CLAIMS = 'https://filetto.example/claims';
const SUB = 'subject-6f1c9d-must-not-be-written';
/** Far from the real time, so that a comparison with the real clock is noticed */
const NOW_MS = Date.parse('2031-05-06T07:08:09.500Z');
const NOW = Math.floor(NOW_MS / 1000);

const AUTH = 'FILETTO_AUTH';
const KEYS = 'FILETTO_AUTH_PUBLIC_KEYS_PATH';
const ISS = 'FILETTO_AUTH_ISSUER';
const AUD = 'FILETTO_AUTH_AUDIENCE';
const POLICY = 'FILETTO_AUTH_POLICY_PATH';

// ---------------------------------------------------------------- keys and tokens (node:crypto only)

interface Pair {
  readonly kid: string;
  readonly publicKey: KeyObject;
  readonly privateKey: KeyObject;
}

const rsa = (kid: string, modulusLength = 2048): Pair => ({ kid, ...crypto.generateKeyPairSync('rsa', { modulusLength }) });
const ec = (kid: string, namedCurve: string): Pair => ({ kid, ...crypto.generateKeyPairSync('ec', { namedCurve }) });
const ed = (kid: string): Pair => ({ kid, ...crypto.generateKeyPairSync('ed25519') });
const jwkOf = (pair: Pair): Json => ({ ...pair.publicKey.export({ format: 'jwk' }), kid: pair.kid });
const privateJwkOf = (pair: Pair): Json => ({ ...pair.privateKey.export({ format: 'jwk' }), kid: pair.kid });

const rsaA = rsa('rsa-a');
const rsaB = rsa('rsa-b');
const ecP256 = ec('ec-256', 'P-256');
const ecP384 = ec('ec-384', 'P-384');
const edKey = ed('ed');
const KNOWN = [rsaA, rsaB, ecP256, ecP384, edKey];
/** The keys of the attacker. They are not in the key file */
const evilRsa = rsa('evil');
const evilEc = ec('evil', 'P-256');

type Signer = (data: string) => Buffer;
const pkcs1 = (hash: string, { privateKey }: Pair): Signer => (data) => crypto.sign(hash, Buffer.from(data), privateKey);
const pss = (hash: string, saltLength: number, { privateKey }: Pair): Signer => (data) =>
  crypto.sign(hash, Buffer.from(data), { key: privateKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength });
const ecdsa = (hash: string, { privateKey }: Pair, dsaEncoding: 'ieee-p1363' | 'der' = 'ieee-p1363'): Signer => (data) =>
  crypto.sign(hash, Buffer.from(data), { key: privateKey, dsaEncoding });
const eddsa = ({ privateKey }: Pair): Signer => (data) => crypto.sign(null, Buffer.from(data), privateKey);
const hmac = (hash: string, secret: string | Buffer): Signer => (data) => crypto.createHmac(hash, secret).update(data).digest();
const nothing: Signer = () => Buffer.alloc(0);

const encode = (value: unknown): string => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

const claims = (changes: Json = {}): Json => ({ iss: ISSUER, aud: AUDIENCE, exp: NOW + 600, sub: SUB, [CLAIMS]: { scope: ['everything'] }, ...changes });
const without = (name: string): Json => Object.fromEntries(Object.entries(claims()).filter(([key]) => key !== name));

/** The payload may be a string: it is then used as it is, so that it need not be JSON */
function jwt(header: Json, payload: unknown, sign: Signer): string {
  const data = `${encode(header)}.${encode(payload)}`;
  return `${data}.${sign(data).toString('base64url')}`;
}

const rs256 = (payload: unknown = claims(), pair = rsaA, header: Json = {}): string => jwt({ alg: 'RS256', typ: 'JWT', kid: pair.kid, ...header }, payload, pkcs1('sha256', pair));

/** A minimal self-signed certificate (node:crypto can read certificates, but not make them). */
function certificateOf({ publicKey, privateKey }: Pair): string {
  const der = (tag: number, ...parts: Buffer[]): Buffer => {
    const body = Buffer.concat(parts);
    const size = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
    return Buffer.concat([Buffer.from([tag, ...size]), body]);
  };
  const algorithm = der(0x30, Buffer.from('06092a864886f70d01010b0500', 'hex'));
  const name = der(0x30, der(0x31, der(0x30, Buffer.from('0603550403', 'hex'), der(0x0c, Buffer.from('evil')))));
  const validity = der(0x30, der(0x17, Buffer.from('250101000000Z')), der(0x17, Buffer.from('450101000000Z')));
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const body = der(0x30, der(0xa0, Buffer.from('020102', 'hex')), Buffer.from('020101', 'hex'), algorithm, name, validity, name, spki);
  return der(0x30, body, algorithm, der(0x03, Buffer.from([0]), crypto.sign('sha256', body, privateKey))).toString('base64');
}

// ---------------------------------------------------------------- the server

class Rig {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-f003-auth-')));
  readonly sourceDir = path.join(this.root, 'source');
  readonly lorePath = path.join(this.root, 'lore');
  readonly stderr: string[] = [];
  now = NOW_MS;
  private count = 0;
  private readonly runnings: Running[] = [];

  constructor() {
    fs.mkdirSync(path.join(this.sourceDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(this.sourceDir, 'docs', 'plan.txt'), 'plan');
    const ui = path.join(this.root, 'ui');
    fs.mkdirSync(path.join(ui, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(ui, 'index.html'), '<!doctype html><title>ui</title>');
    fs.writeFileSync(path.join(ui, 'assets', 'app.js'), 'export {};');
  }

  file(content: unknown): string {
    const target = path.join(this.root, `config-${++this.count}.json`);
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
    return target;
  }

  /** The four settings. The policy shows everything, so that these tests do not depend on the scopes (Task-8) */
  auth(changes: Env = {}): Env {
    return {
      [AUTH]: 'on',
      [KEYS]: this.file({ keys: KNOWN.map(jwkOf) }),
      [ISS]: ISSUER,
      [AUD]: AUDIENCE,
      [POLICY]: this.file({ version: 'v1', scopes: { everything: [''] } }),
      ...changes,
    };
  }

  options(env: Env, overrides: Partial<StartOptions> = {}): StartOptions {
    return {
      env: {
        FILETTO_SOURCE_PATH: this.sourceDir,
        FILETTO_LORE_PATH: this.lorePath,
        FILETTO_TRASH_PATH: path.join(this.root, 'trash'),
        FILETTO_DERIVED_PATH: path.join(this.root, 'derived'),
        FILETTO_UI_PATH: path.join(this.root, 'ui'),
        ...env,
      },
      stderr: { write: (text: string) => this.stderr.push(text) },
      listen: false,
      ingestion: false,
      clock: () => new Date(this.now),
      ...overrides,
    };
  }

  async run(env: Env, overrides: Partial<StartOptions> = {}): Promise<Running> {
    const result = await start(this.options(env, overrides));
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${this.stderr.join('')}`);
    this.runnings.push(result.running);
    return result.running;
  }

  /** The start must be refused with the exit code of a configuration error. Returns what was written to stderr. */
  async refused(env: Env, label: string, overrides: Partial<StartOptions> = {}): Promise<string> {
    const written: string[] = [];
    const result = await start(this.options(env, { ...overrides, stderr: { write: (text: string) => written.push(text) } }));
    if (result.ok) await result.running.close();
    expect(result, `${label}: the start must be refused`).toEqual({ ok: false, exitCode: 78 });
    return written.join('');
  }

  /** The source directory, to notice an operation that was carried out */
  files(): string[] {
    return fs.readdirSync(this.sourceDir, { recursive: true }).map(String).sort();
  }

  async dispose(): Promise<void> {
    for (const running of this.runnings) await running.close().catch(() => undefined);
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const TOOLS_LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

interface Send {
  readonly method?: string;
  readonly token?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

async function send(running: Running, target: string, { method = 'GET', token, headers = {}, body }: Send = {}): Promise<Response> {
  const json = body === undefined ? {} : { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const authorization = token === undefined ? {} : { authorization: `Bearer ${token}` };
  return await running.handle(new Request(`http://localhost${target}`, { method, headers: { ...json, ...authorization, ...headers }, ...(body === undefined ? {} : { body }) }));
}

const mcp = (running: Running, options: Send = {}, target = '/mcp'): Promise<Response> => send(running, target, { method: 'POST', body: TOOLS_LIST, ...options });

/** 401 of the promised shape. Returns the body: it must not depend on the reason. */
async function unauthorized(response: Response, label: string): Promise<string> {
  const text = await response.text();
  expect(response.status, `${label}: ${text.slice(0, 200)}`).toBe(401);
  expect(response.headers.get('www-authenticate'), label).toBe('Bearer');
  expect(JSON.parse(text), label).toEqual({ error: { code: 'unauthorized', message: expect.stringMatching(/./) } });
  return text;
}

async function status(response: Promise<Response>): Promise<number> {
  const received = await response;
  await received.arrayBuffer();
  return received.status;
}

/** The routes that answer without a JWT. Every other route needs one. */
const OPEN = ['GET /api/health', 'GET /api/openapi.json'];

/** All the routes of the document (and so also those that will be added later), with something in the place of `{…}` */
async function routesOf(running: Running, prefix = ''): Promise<{ key: string; method: string; target: string }[]> {
  const document = (await (await send(running, `${prefix}/api/openapi.json`)).json()) as { paths: Record<string, Json> };
  return Object.entries(document.paths).flatMap(([route, methods]) =>
    Object.keys(methods).map((method) => ({ key: `${method.toUpperCase()} ${route}`, method: method.toUpperCase(), target: `${prefix}${route.replace(/\{[^}]+\}/g, 'x')}` })),
  );
}

describe('JWT の検証(認可を適用するとき)', () => {
  let rig: Rig;
  let running: Running;
  /** A server of the attacker with its own key set. It must never be asked. */
  let evilServer: http.Server;
  let evilUrl: string;
  let evilRequests = 0;

  beforeAll(async () => {
    rig = new Rig();
    running = await rig.run(rig.auth({ FILETTO_ALLOWED_ORIGINS: 'https://app.example' }));
    evilServer = http.createServer((_request, response) => {
      evilRequests += 1;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ keys: [jwkOf(evilRsa), { ...jwkOf(evilRsa), kid: rsaA.kid }] }));
    });
    await new Promise<void>((resolve) => evilServer.listen(0, '127.0.0.1', resolve));
    evilUrl = `http://127.0.0.1:${(evilServer.address() as AddressInfo).port}/jwks.json`;
  });

  afterAll(async () => {
    evilServer.close();
    await rig.dispose();
  });

  /** Both entrances refuse each of the tokens, always with the same body */
  async function refuseAll(cases: readonly (readonly [label: string, token: string])[]): Promise<void> {
    const reference = await unauthorized(await send(running, '/api/files'), 'no token');
    // The entrances are open to a valid token at this moment
    expect(await status(send(running, '/api/files', { token: rs256() })), 'control').toBe(200);
    for (const [label, token] of cases) {
      expect(await unauthorized(await send(running, '/api/files', { token }), label), label).toBe(reference);
      expect(await unauthorized(await mcp(running, { token }), `${label} (mcp)`), label).toBe(reference);
    }
  }

  async function acceptAll(cases: readonly (readonly [label: string, token: string])[]): Promise<void> {
    for (const [label, token] of cases) {
      expect(await status(send(running, '/api/files', { token })), label).toBe(200);
      expect(await status(mcp(running, { token })), `${label} (mcp)`).toBe(200);
    }
  }

  it('F-003/AC-24 OpenAPI の文書に在るすべての経路は、JWT が無ければ 401(除くのは health と openapi.json だけ)で、正しい JWT なら 401 にならない', async () => {
    const routes = await routesOf(running);
    const listed = listApiRoutes(createApp({ source: await openSourceRoot(rig.sourceDir) })).map((route) => `${route.method} ${route.path}`);
    expect(routes.map((route) => route.key).sort()).toEqual(listed.sort());
    expect(routes.length).toBeGreaterThan(10);

    const tampered = `${rs256().slice(0, -8)}AAAAAAAA`;
    for (const { key, method, target } of routes) {
      if (OPEN.includes(key)) {
        expect(await status(send(running, target, { method })), key).toBe(200);
        continue;
      }
      await unauthorized(await send(running, target, { method }), key);
      await unauthorized(await send(running, target, { method, token: tampered }), `${key} (tampered)`);
      expect(await status(send(running, target, { method, token: rs256() })), `${key} (valid)`).not.toBe(401);
    }
  });

  it('F-003/AC-24 入力の検査や 404 より先に 401 を返す。知らない /api/ の経路、ほかのメソッド、/mcp のどのメソッドでも同じ', async () => {
    for (const target of ['/api/', '/api/nothing', '/api/health/x', '/api/healthz', '/api/openapi.json/x', '/api/search', '/api/history?limit=zero', '/api/documents/x/text?start=-1']) {
      await unauthorized(await send(running, target), target);
    }
    for (const target of ['/api/files', '/api/trash', '/api/search?q=x', '/mcp']) {
      for (const method of ['PUT', 'PATCH', 'OPTIONS', 'DELETE']) await unauthorized(await send(running, target, { method }), `${method} ${target}`);
      expect(await status(send(running, target, { method: 'HEAD' })), `HEAD ${target}`).toBe(401);
    }
    await unauthorized(await send(running, '/mcp'), 'GET /mcp');
    await unauthorized(await mcp(running, { body: 'not json' }), 'POST /mcp with a broken body');
    await unauthorized(await send(running, '/api/files/move', { method: 'POST', body: '{' }), 'move with a broken body');
    expect(await status(send(running, '/api/nothing', { token: rs256() }))).toBe(404);
  });

  it('F-003/AC-24 経路の書き方を変えても(パーセント符号化、重なった /、大文字、健康の確認の経路を装う)、JWT 無しでは届かない', async () => {
    const targets = [
      '/%61pi/files',
      '/api/%66iles',
      '/%61%70%69/files',
      '/%2561pi/files',
      '/api%2Ffiles',
      '/api%5Cfiles',
      '//api/files',
      '/api//files',
      '/API/files',
      '/Api/Files',
      '/api/files/',
      '/./api/files',
      '/x/../api/files',
      '/x/%2e%2e/api/files',
      '/api/health/../files',
      '/api/health/%2e%2e/files',
      '/api/health/..%2Ffiles',
      '/api/health%2F..%2Ffiles',
      '/api/openapi.json/../files',
      '/api/files?/api/health',
      '/api/files?x=/api/openapi.json',
      '/api/files;/api/health',
      '/assets/../api/files',
      '/assets/..%2Fapi%2Ffiles',
    ];
    for (const target of targets) {
      const response = await send(running, target);
      const text = await response.text();
      expect(response.status, target).toBeGreaterThanOrEqual(400);
      expect(response.status, target).toBeLessThan(500);
      expect(text, target).not.toContain('docs');
    }
    for (const target of ['/%6dcp', '/mcp/', '//mcp', '/MCP', '/%6D%63%70', '/api/../mcp', '/api/health/../../mcp']) {
      const response = await mcp(running, {}, target);
      expect(response.status, target).toBeGreaterThanOrEqual(400);
      expect(await response.text(), target).not.toContain('delete_file');
    }
  });

  it('F-003/AC-24 JWT が無い・正しくない削除と移動は、実行されない', async () => {
    const before = rig.files();
    const move = JSON.stringify({ from: 'docs/plan.txt', to: 'docs/moved.txt' });
    const tool = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delete_file', arguments: { path: 'docs/plan.txt' } } });
    for (const token of [undefined, rs256(claims(), evilRsa, { kid: rsaA.kid })]) {
      const authorization = token === undefined ? {} : { token };
      await unauthorized(await send(running, '/api/files?path=docs/plan.txt', { method: 'DELETE', ...authorization }), 'delete');
      await unauthorized(await send(running, '/api/files/move', { method: 'POST', body: move, ...authorization }), 'move');
      await unauthorized(await mcp(running, { body: tool, ...authorization }), 'delete_file');
      expect(rig.files()).toEqual(before);
    }
  });

  it('F-003/AC-24 JWT は Authorization ヘッダーの Bearer だけを見る(名前の大文字・小文字は問わない)。ほかの場所の JWT では 401', async () => {
    const token = rs256();
    for (const scheme of ['Bearer', 'bearer', 'BEARER', 'bEaReR']) {
      expect(await status(send(running, '/api/files', { headers: { authorization: `${scheme} ${token}` } })), scheme).toBe(200);
    }
    for (const spaces of ['  ', '     ']) {
      expect(await status(send(running, '/api/files', { headers: { authorization: `Bearer${spaces}${token}` } })), `${spaces.length} spaces`).toBe(200);
    }
    const reference = await unauthorized(await send(running, '/api/files'), 'no header');
    const headers: Record<string, string>[] = [
      ...[token, 'Bearer', `Basic ${token}`, `JWT ${token}`, `Token ${token}`, `Bearer${token}`, `Bearer:${token}`, `Bearer ${token} x`, `Bearer x ${token}`, `Bearer ${token}, Bearer ${token}`, `Bearer "${token}"`, `Basic ${Buffer.from(`user:${token}`).toString('base64')}`].map(
        (authorization) => ({ authorization }),
      ),
      { cookie: `access_token=${token}; token=${token}; jwt=${token}; Authorization=Bearer%20${token}` },
      ...['x-authorization', 'proxy-authorization', 'x-access-token', 'x-forwarded-authorization', 'www-authenticate'].map((name) => ({ [name]: `Bearer ${token}` })),
    ];
    for (const header of headers) {
      const label = JSON.stringify(header).slice(0, 60);
      expect(await unauthorized(await send(running, '/api/files', { headers: header }), label), label).toBe(reference);
    }
    for (const name of ['access_token', 'token', 'jwt', 'authorization', 'bearer']) {
      await unauthorized(await send(running, `/api/files?${name}=${token}`), name);
      await unauthorized(await send(running, `/api/files?${name}=Bearer%20${token}`), name);
    }
  });

  it('F-003/AC-30 RS256・PS256・ES256・EdDSA の正しい署名を受理する。aud は、設定の値を含む配列でもよい', async () => {
    await acceptAll([
      ['RS256', rs256()],
      ['PS256', jwt({ alg: 'PS256', kid: rsaA.kid }, claims(), pss('sha256', 32, rsaA))],
      ['ES256', jwt({ alg: 'ES256', kid: ecP256.kid }, claims(), ecdsa('sha256', ecP256))],
      ['EdDSA', jwt({ alg: 'EdDSA', kid: edKey.kid }, claims(), eddsa(edKey))],
      ['aud as an array', rs256(claims({ aud: ['another', AUDIENCE] }))],
      ['aud as an array of one', rs256(claims({ aud: [AUDIENCE] }))],
    ]);
  });

  it('F-003/AC-53 鍵が 2 つ以上在るとき、kid の指す鍵で検証する', async () => {
    await acceptAll([
      ['the first key', rs256(claims(), rsaA)],
      ['the second key', rs256(claims(), rsaB)],
    ]);
    await refuseAll([
      ['kid of A, signed by B', rs256(claims(), rsaB, { kid: rsaA.kid })],
      ['kid of B, signed by A', rs256(claims(), rsaA, { kid: rsaB.kid })],
      ['kid of the EC key, signed by RSA', rs256(claims(), rsaA, { kid: ecP256.kid })],
    ]);
  });

  it('F-003/AC-53 kid の無い鍵が 1 つだけなら、kid の無い JWT を、その鍵で検証する', async () => {
    const { kid: _kid, ...jwk } = jwkOf(ecP256);
    const single = await rig.run(rig.auth({ [KEYS]: rig.file({ keys: [jwk] }) }));
    expect(await status(send(single, '/api/files', { token: jwt({ alg: 'ES256' }, claims(), ecdsa('sha256', ecP256)) }))).toBe(200);
    await unauthorized(await send(single, '/api/files', { token: jwt({ alg: 'ES256' }, claims(), ecdsa('sha256', evilEc)) }), 'another key');
    await unauthorized(await send(single, '/api/files', { token: rs256() }), 'a key that is not in this file');
  });

  it('F-003/AC-53 kid の無い JWT は、同じ種類の鍵が 2 つ在るとき、1 つずつ試す。どの鍵でも検証できなければ 401', async () => {
    const other = ec('ec-2', 'P-256');
    const several = await rig.run(rig.auth({ [KEYS]: rig.file({ keys: [rsaA, rsaB, ecP256, other].map(jwkOf) }) }));
    const signers: [string, string, (pair: Pair) => Signer, Pair[], Pair][] = [
      ['RS256', 'RS256', (pair) => pkcs1('sha256', pair), [rsaA, rsaB], evilRsa],
      ['PS256', 'PS256', (pair) => pss('sha256', 32, pair), [rsaA, rsaB], evilRsa],
      ['ES256', 'ES256', (pair) => ecdsa('sha256', pair), [ecP256, other], evilEc],
    ];
    const reference = await unauthorized(await send(several, '/api/files'), 'no token');
    for (const [label, alg, sign, known, unknown] of signers) {
      for (const [index, pair] of known.entries()) {
        const token = (payload: Json): string => jwt({ alg }, payload, sign(pair));
        expect(await status(send(several, '/api/files', { token: token(claims()) })), `${label}, key ${index}`).toBe(200);
        expect(await status(mcp(several, { token: token(claims()) })), `${label}, key ${index} (mcp)`).toBe(200);
        // Trying the keys must not skip the other checks
        for (const change of [{ exp: NOW }, { exp: undefined }, { nbf: NOW + 1 }, { iss: 'https://evil.example' }, { aud: 'another' }]) {
          const name = `${label}, key ${index}, ${Object.keys(change)[0]}`;
          expect(await unauthorized(await send(several, '/api/files', { token: token(claims(change)) }), name), name).toBe(reference);
        }
      }
      expect(await unauthorized(await send(several, '/api/files', { token: jwt({ alg }, claims(), sign(unknown)) }), label), label).toBe(reference);
    }
    expect(await unauthorized(await send(several, '/api/files', { token: jwt({ alg: 'RS384' }, claims(), pkcs1('sha384', rsaB)) }), 'RS384')).toBe(reference);
    expect(await unauthorized(await send(several, '/api/files', { token: jwt({ alg: 'none' }, claims(), nothing) }), 'none')).toBe(reference);
  });

  it('F-003/AC-30 F-003/AC-54 使えない公開鍵(2048 ビット未満の RSA、P-384)だけなら起動を中止し、使える鍵と混ざっていれば、使える鍵だけで検証する', async () => {
    const weak = [rsa('weak-1024', 1024), rsa('weak-2040', 2040)];
    for (const [label, pairs] of [['RSA 1024', weak.slice(0, 1)], ['RSA 2040', weak.slice(1)], ['P-384', [ecP384]], ['all of them', [...weak, ecP384]]] as const) {
      expect(await rig.refused(rig.auth({ [KEYS]: rig.file({ keys: pairs.map(jwkOf) }) }), label), label).toContain(KEYS);
    }
    const mixed = await rig.run(rig.auth({ [KEYS]: rig.file({ keys: [...weak, ecP384, rsaA, ecP256].map(jwkOf) }) }));
    for (const [label, token] of [
      ['RSA 2048', rs256()],
      ['P-256', jwt({ alg: 'ES256', kid: ecP256.kid }, claims(), ecdsa('sha256', ecP256))],
      // Only one usable RSA key remains, so that no kid is needed
      ['RSA 2048 without kid', jwt({ alg: 'RS256' }, claims(), pkcs1('sha256', rsaA))],
    ] as const) {
      expect(await status(send(mixed, '/api/files', { token })), label).toBe(200);
    }
    for (const pair of weak) {
      await unauthorized(await send(mixed, '/api/files', { token: rs256(claims(), pair) }), pair.kid);
      await unauthorized(await send(mixed, '/api/files', { token: jwt({ alg: 'RS256' }, claims(), pkcs1('sha256', pair)) }), `${pair.kid} without kid`);
    }
    await unauthorized(await send(mixed, '/api/files', { token: jwt({ alg: 'ES384', kid: ecP384.kid }, claims(), ecdsa('sha384', ecP384)) }), 'P-384');
  });

  it('F-003/AC-53 改ざんした本文・ヘッダー、別の鍵の署名、壊した署名は 401', async () => {
    const [header = '', payload = '', signature = ''] = rs256().split('.');
    const bytes = Buffer.from(signature, 'base64url');
    const flipped = Buffer.from(bytes);
    flipped[100] = (flipped[100] ?? 0) ^ 1;
    const es = (sign: Signer): string => jwt({ alg: 'ES256', kid: ecP256.kid }, claims(), sign);
    await refuseAll([
      ['another scope in the payload', `${header}.${encode(claims({ [CLAIMS]: { scope: ['everything', 'more'] } }))}.${signature}`],
      ['a later exp in the payload', `${header}.${encode(claims({ exp: NOW + 9999 }))}.${signature}`],
      ['another member in the header', `${encode({ alg: 'RS256', typ: 'JWT', kid: rsaA.kid, x: 1 })}.${payload}.${signature}`],
      ['signature of another token', `${header}.${payload}.${rs256(claims({ sub: 'other' })).split('.')[2]}`],
      ['one bit of the signature', `${header}.${payload}.${flipped.toString('base64url')}`],
      ['a truncated signature', `${header}.${payload}.${bytes.subarray(0, 255).toString('base64url')}`],
      ['no signature', `${header}.${payload}.`],
      ['RS256 with a signature of zeros', `${header}.${payload}.${Buffer.alloc(256).toString('base64url')}`],
      ['another RSA key', rs256(claims(), evilRsa, { kid: rsaA.kid })],
      ['another RSA key, its own kid', rs256(claims(), evilRsa)],
      ['another EC key', es(ecdsa('sha256', evilEc))],
      ['another Ed25519 key', jwt({ alg: 'EdDSA', kid: edKey.kid }, claims(), eddsa(ed('x')))],
      ['ES256 with r = s = 0', es(() => Buffer.alloc(64))],
      ['ES256 with an empty signature', es(nothing)],
      ['ES256 in DER', es(ecdsa('sha256', ecP256, 'der'))],
    ]);
  });

  it('F-003/AC-30 共有秘密の方式(HS256 / HS384 / HS512)を、公開鍵の文字列を秘密に使ったものも含めて 401 にする', async () => {
    const cases: [string, string][] = [];
    const keyFile = JSON.stringify({ keys: KNOWN.map(jwkOf) });
    for (const pair of [rsaA, ecP256, edKey]) {
      const pem = pair.publicKey.export({ format: 'pem', type: 'spki' }).toString();
      const jwk = pair.publicKey.export({ format: 'jwk' });
      const secrets: Record<string, string | Buffer> = {
        PEM: pem,
        'PEM without the last line break': pem.trimEnd(),
        DER: pair.publicKey.export({ format: 'der', type: 'spki' }),
        JWK: JSON.stringify(jwk),
        'JWK with kid': JSON.stringify(jwkOf(pair)),
        'value in the JWK': String(jwk.n ?? jwk.x),
        'bytes of the value in the JWK': Buffer.from(String(jwk.n ?? jwk.x), 'base64url'),
        kid: pair.kid,
        'key file': keyFile,
        empty: '',
      };
      if (pair === rsaA) secrets['PEM (PKCS #1)'] = pair.publicKey.export({ format: 'pem', type: 'pkcs1' }).toString();
      for (const [name, secret] of Object.entries(secrets)) {
        for (const size of ['256', '384', '512']) {
          cases.push([`HS${size} with ${name} of ${pair.kid}`, jwt({ alg: `HS${size}`, typ: 'JWT', kid: pair.kid }, claims(), hmac(`sha${size}`, secret))]);
        }
        cases.push([`HS256 without kid, with ${name} of ${pair.kid}`, jwt({ alg: 'HS256' }, claims(), hmac('sha256', secret))]);
        // The header claims the asymmetric algorithm, and the signature is the MAC
        cases.push([`MAC as RS256 with ${name} of ${pair.kid}`, jwt({ alg: 'RS256', kid: pair.kid }, claims(), hmac('sha256', secret))]);
      }
    }
    await refuseAll(cases);
  });

  it('F-003/AC-30 alg: none、4 つの方式でないもの、alg と鍵の種類の取り違えは 401(署名そのものは正しい)', async () => {
    const [header = '', payload = '', signature = ''] = rs256().split('.');
    const header2 = (alg: unknown): string => encode({ alg, kid: rsaA.kid });
    await refuseAll([
      ...['none', 'None', 'NONE', 'nOnE', 'none ', ''].flatMap((alg): [string, string][] => [
        [`alg ${JSON.stringify(alg)}, no signature`, jwt({ alg, kid: rsaA.kid }, claims(), nothing)],
        [`alg ${JSON.stringify(alg)}, no kid`, jwt({ alg }, claims(), nothing)],
        [`alg ${JSON.stringify(alg)}, signed`, jwt({ alg, kid: rsaA.kid }, claims(), pkcs1('sha256', rsaA))],
      ]),
      ['alg none, two parts', `${encode({ alg: 'none' })}.${encode(claims())}`],
      ['no alg', jwt({ kid: rsaA.kid }, claims(), pkcs1('sha256', rsaA))],
      ['alg as an array', `${header2(['RS256'])}.${payload}.${signature}`],
      ['alg null', `${header2(null)}.${payload}.${signature}`],
      ['alg in lower case', jwt({ alg: 'rs256', kid: rsaA.kid }, claims(), pkcs1('sha256', rsaA))],
      ['RS384', jwt({ alg: 'RS384', kid: rsaA.kid }, claims(), pkcs1('sha384', rsaA))],
      ['RS512', jwt({ alg: 'RS512', kid: rsaA.kid }, claims(), pkcs1('sha512', rsaA))],
      ['RS1', jwt({ alg: 'RS1', kid: rsaA.kid }, claims(), pkcs1('sha1', rsaA))],
      ['PS384', jwt({ alg: 'PS384', kid: rsaA.kid }, claims(), pss('sha384', 48, rsaA))],
      ['PS512', jwt({ alg: 'PS512', kid: rsaA.kid }, claims(), pss('sha512', 64, rsaA))],
      ['ES384', jwt({ alg: 'ES384', kid: ecP384.kid }, claims(), ecdsa('sha384', ecP384))],
      ['ES256 with the P-384 key', jwt({ alg: 'ES256', kid: ecP384.kid }, claims(), ecdsa('sha256', ecP384))],
      ['Ed25519 (RFC 9864)', jwt({ alg: 'Ed25519', kid: edKey.kid }, claims(), eddsa(edKey))],
      ['RS256 signed as PS256', jwt({ alg: 'RS256', kid: rsaA.kid }, claims(), pss('sha256', 32, rsaA))],
      ['PS256 signed as RS256', jwt({ alg: 'PS256', kid: rsaA.kid }, claims(), pkcs1('sha256', rsaA))],
      ['RS256 with the EC key', jwt({ alg: 'RS256', kid: ecP256.kid }, claims(), ecdsa('sha256', ecP256))],
      ['EdDSA with the EC key', jwt({ alg: 'EdDSA', kid: ecP256.kid }, claims(), ecdsa('sha256', ecP256))],
      ['ES256 with the Ed25519 key', jwt({ alg: 'ES256', kid: edKey.kid }, claims(), eddsa(edKey))],
      ['header that is not JSON', `${encode('not json')}.${payload}.${signature}`],
      ['no header', `.${payload}.${signature}`],
      ['header of another token', `${header2('RS256')}x.${payload}.${signature}`],
      ['the header alone', header],
    ]);
  });

  it('F-003/AC-31 ヘッダーに埋め込んだ鍵(jwk・jku・x5u・x5c)で自分が署名した JWT は 401 で、その場所へ取りにも行かない', async () => {
    const certificate = certificateOf(evilRsa);
    // The certificate itself is sound: what is refused is its use
    const parsed = new crypto.X509Certificate(Buffer.from(certificate, 'base64'));
    expect(parsed.verify(evilRsa.publicKey)).toBe(true);
    const embedded: Record<string, Json> = {
      jwk: { jwk: jwkOf(evilRsa) },
      'jwk with a known kid': { jwk: { ...jwkOf(evilRsa), kid: rsaA.kid } },
      jku: { jku: evilUrl },
      x5u: { x5u: evilUrl },
      x5c: { x5c: [certificate] },
      all: { jwk: jwkOf(evilRsa), jku: evilUrl, x5u: evilUrl, x5c: [certificate] },
    };
    const cases = Object.entries(embedded).flatMap(([label, header]): [string, string][] => [
      [`${label}, own kid`, rs256(claims(), evilRsa, header)],
      [`${label}, known kid`, rs256(claims(), evilRsa, { ...header, kid: rsaA.kid })],
      [`${label}, no kid`, jwt({ alg: 'RS256', ...header }, claims(), pkcs1('sha256', evilRsa))],
    ]);
    // A symmetric key in the header
    const secret = crypto.randomBytes(32);
    cases.push(['oct jwk', jwt({ alg: 'HS256', jwk: { kty: 'oct', k: secret.toString('base64url') } }, claims(), hmac('sha256', secret))]);
    await refuseAll(cases);
    expect(evilRequests).toBe(0);
  });

  it('F-003/AC-53 exp が無い・ちょうど・過ぎた、nbf が先、iss と aud の違い、JWT の形でないものは 401。理由は応答に出さない', async () => {
    const [header = '', payload = '', signature = ''] = rs256().split('.');
    await refuseAll([
      ['no exp', rs256(without('exp'))],
      ['exp null', rs256(claims({ exp: null }))],
      ['exp as a string', rs256(claims({ exp: String(NOW + 600) }))],
      ['exp exactly now', rs256(claims({ exp: NOW }))],
      ['exp one second ago', rs256(claims({ exp: NOW - 1 }))],
      ['exp after the real time, before the time of the server', rs256(claims({ exp: NOW - 365 * 24 * 3600 }))],
      ['exp 0', rs256(claims({ exp: 0 }))],
      ['nbf in a second', rs256(claims({ nbf: NOW + 1 }))],
      ['nbf in an hour', rs256(claims({ nbf: NOW + 3600, exp: NOW + 7200 }))],
      ['no iss', rs256(without('iss'))],
      ['another iss', rs256(claims({ iss: 'https://evil.example' }))],
      ['iss with a slash', rs256(claims({ iss: `${ISSUER}/` }))],
      ['the beginning of iss', rs256(claims({ iss: ISSUER.slice(0, -1) }))],
      ['iss in capitals', rs256(claims({ iss: ISSUER.toUpperCase() }))],
      ['iss as an array', rs256(claims({ iss: [ISSUER] }))],
      ['no aud', rs256(without('aud'))],
      ['another aud', rs256(claims({ aud: 'another' }))],
      ['aud that contains the value', rs256(claims({ aud: `${AUDIENCE}-admin` }))],
      ['two values in one string', rs256(claims({ aud: `another ${AUDIENCE}` }))],
      ['array without the value', rs256(claims({ aud: ['another', `${AUDIENCE}2`] }))],
      ['empty array', rs256(claims({ aud: [] }))],
      ['aud as an object', rs256(claims({ aud: { [AUDIENCE]: true } }))],
      ['not a JWT', 'abc'],
      ['two parts', `${header}.${payload}`],
      ['empty parts', '..'],
      ['four parts', `${header}.${payload}.${signature}.${signature}`],
      ['five parts', `${header}.${payload}.${signature}.${payload}.${signature}`],
      ['JSON serialization', JSON.stringify({ protected: header, payload, signature })],
      ['payload that is not JSON', rs256('not json')],
      ['payload null', rs256('null')],
      ['payload that is an array', rs256([claims()])],
      ['payload that is a string', rs256('"text"')],
      ['empty payload', rs256('')],
    ]);
  });

  it('F-003/AC-53 期限は、余裕なしに、サーバーの時計で比べる', async () => {
    const token = rs256(claims({ exp: NOW + 10, nbf: NOW }));
    const at = async (ms: number): Promise<number> => {
      rig.now = ms;
      return await status(send(running, '/api/files', { token }));
    };
    try {
      expect(await at(NOW * 1000 - 1000), 'one second before nbf').toBe(401);
      expect(await at(NOW * 1000), 'at nbf').toBe(200);
      expect(await at((NOW + 10) * 1000 - 1), 'just before exp').toBe(200);
      expect(await at((NOW + 10) * 1000), 'at exp').toBe(401);
      expect(await at((NOW + 11) * 1000), 'after exp').toBe(401);
      expect(await at(NOW * 1000), 'the result was not kept').toBe(200);
    } finally {
      rig.now = NOW_MS;
    }
  });

  it('F-003/AC-24 Host と Origin の検査(403)と、CORS の事前の要求(204)は、認可より先のまま。画面の静的なファイルには JWT を求めない', async () => {
    const forbidden = async (headers: Record<string, string>, code: string): Promise<void> => {
      for (const token of [undefined, rs256()]) {
        const response = await send(running, '/api/files', { headers, ...(token === undefined ? {} : { token }) });
        expect(response.status, code).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code } });
      }
    };
    await forbidden({ host: 'evil.example' }, 'forbidden-host');
    await forbidden({ origin: 'https://evil.example' }, 'forbidden-origin');

    const origin = 'https://app.example';
    for (const target of ['/api/files', '/mcp']) {
      const preflight = await send(running, target, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
      expect(preflight.status, target).toBe(204);
      expect(preflight.headers.get('access-control-allow-headers')).toBe('authorization');
    }
    await unauthorized(await send(running, '/api/files', { headers: { origin } }), 'an allowed origin');

    expect(await status(send(running, '/'))).toBe(200);
    expect(await status(send(running, '/assets/app.js'))).toBe(200);
  });

  it('F-003/AC-24 FILETTO_BASE_PATH が在っても、その下の同じ経路に JWT を求める', async () => {
    const based = await rig.run(rig.auth({ FILETTO_BASE_PATH: '/apps/filetto' }));
    const routes = await routesOf(based, '/apps/filetto');
    expect(routes.length).toBeGreaterThan(10);
    for (const { key, method, target } of routes) {
      if (OPEN.includes(key)) {
        expect(await status(send(based, target, { method })), key).toBe(200);
        continue;
      }
      await unauthorized(await send(based, target, { method }), key);
      expect(await status(send(based, target, { method, token: rs256() })), `${key} (valid)`).not.toBe(401);
    }
    await unauthorized(await mcp(based, {}, '/apps/filetto/mcp'), 'mcp');
    expect(await status(mcp(based, { token: rs256() }, '/apps/filetto/mcp'))).toBe(200);
    await unauthorized(await send(based, '/apps/filetto/api/nothing'), 'unknown route');
    expect(await status(send(based, '/apps/filetto/'))).toBe(200);
    for (const target of ['/api/files', '/apps/%66iletto/api/files', '/apps/filetto/%61pi/files', '/apps/filetto//api/files']) {
      const response = await send(based, target);
      expect(response.status, target).toBeGreaterThanOrEqual(400);
      expect(await response.text(), target).not.toContain('docs');
    }
  });

  it('F-003/AC-31 F-003/AC-33 公開鍵とローカルポリシーは、起動のときに 1 回だけ読む', async () => {
    const env = rig.auth();
    const started = await rig.run(env);
    fs.writeFileSync(env[KEYS] ?? '', JSON.stringify({ keys: [jwkOf(evilRsa)] }));
    fs.rmSync(env[POLICY] ?? '');
    expect(await status(send(started, '/api/files', { token: rs256() }))).toBe(200);
    await unauthorized(await send(started, '/api/files', { token: rs256(claims(), evilRsa) }), 'a key that was written later');
  });

  it('F-003/AC-24 標準エラー出力にも、台帳などのファイルにも、JWT と sub を書かない', async () => {
    const tokens = [rs256(), rs256(claims({ exp: NOW - 1 })), rs256(claims(), evilRsa), 'broken-token-3b7e'];
    for (const token of tokens) {
      for (const { method, target } of await routesOf(running)) await status(send(running, target, { method, token }));
      await status(mcp(running, { token }));
    }
    const needles = [SUB, encode(claims()).slice(0, 60), 'broken-token-3b7e', ...tokens.slice(0, 3).map((token) => (token.split('.')[2] ?? '').slice(0, 40))];
    const written = new Map([['stderr', Buffer.from(rig.stderr.join(''))]]);
    for (const name of fs.readdirSync(rig.root, { recursive: true }).map(String)) {
      const target = path.join(rig.root, name);
      if (fs.statSync(target).isFile()) written.set(name, fs.readFileSync(target));
    }
    expect([...written.keys()].some((name) => name.endsWith('filetto.db'))).toBe(true);
    for (const [name, content] of written) for (const needle of needles) expect(content.includes(needle), `${name}: ${needle}`).toBe(false);
  });
});

describe('JWT を発行しない', () => {
  it('F-003/AC-27 src/ は、署名する関数も、秘密鍵を作る・読む関数も使わない', () => {
    const root = path.resolve(import.meta.dirname, '../../src');
    const sources = fs.readdirSync(root, { recursive: true }).map(String).filter((name) => name.endsWith('.ts'));
    expect(sources.length).toBeGreaterThan(10);
    const forbidden = /\b(SignJWT|CompactSign|FlattenedSign|GeneralSign|UnsecuredJWT|EncryptJWT|importPKCS8|generateSecret|generateKeyPair|generateKeyPairSync|createSign|createPrivateKey|createHmac)\b|\bsubtle\s*\.\s*sign\b|\bcrypto\s*\.\s*sign\b|(?<![.\w])sign\s*\(/;
    for (const name of sources) expect(forbidden.exec(fs.readFileSync(path.join(root, name), 'utf8'))?.[0], name).toBeUndefined();
  });
});

describe('認可の設定', () => {
  let rig: Rig;

  beforeAll(() => {
    rig = new Rig();
  });

  afterAll(async () => {
    await rig.dispose();
  });

  it('F-003/AC-29 FILETTO_AUTH が未設定・空・off なら、JWT が無くても、正しくない JWT でも、いままでどおり応答する', async () => {
    for (const value of [undefined, '', 'off']) {
      const running = await rig.run(value === undefined ? {} : { [AUTH]: value });
      for (const headers of [{}, { authorization: 'Bearer broken' }]) {
        const label = `${String(value)} ${JSON.stringify(headers)}`;
        const response = await send(running, '/api/files', { headers });
        expect(response.status, label).toBe(200);
        expect(await response.json(), label).toMatchObject({ entries: [{ name: 'docs' }] });
        for (const { key, method, target } of await routesOf(running)) expect(await status(send(running, target, { method, headers })), `${label} ${key}`).not.toBe(401);
        expect(await status(mcp(running, { headers })), label).toBe(200);
        expect(await status(send(running, '/api/nothing', { headers })), label).toBe(404);
      }
      await running.close();
    }
  });

  it('F-003/AC-29 FILETTO_AUTH がほかの値なら、適用しないまま始めずに、起動を中止する', async () => {
    for (const value of ['ON', 'On', 'true', '1', 'yes', 'enabled', 'OFF', 'false', '0', ' on', 'on ']) {
      expect(await rig.refused(rig.auth({ [AUTH]: value }), JSON.stringify(value))).toContain(AUTH);
    }
  });

  it('F-003/AC-54 公開鍵・発行者・宛先・ローカルポリシーのどれかが無い・空なら起動を中止し、足りない変数の名前をすべて書く', async () => {
    const names = [KEYS, ISS, AUD, POLICY];
    for (const missing of [...names.map((name) => [name]), [KEYS, POLICY], [ISS, AUD], names]) {
      for (const value of [undefined, '']) {
        const written = await rig.refused(rig.auth(Object.fromEntries(missing.map((name) => [name, value]))), missing.join(', '));
        expect(names.filter((name) => written.includes(name)), written).toEqual(missing);
      }
    }
  });

  it('F-003/AC-54 公開鍵のファイルを読めない・形が違う・公開鍵でない鍵が 1 つでも在るなら、起動を中止する。鍵の値は書き出さない', async () => {
    const good = jwkOf(ecP256);
    const secret = crypto.randomBytes(32).toString('base64url');
    const { n: _n, ...incomplete } = jwkOf(rsaA);
    const files: Record<string, string> = {
      'no such file': path.join(rig.root, 'none.json'),
      directory: rig.root,
      empty: rig.file(''),
      'not JSON': rig.file('{'),
      PEM: rig.file(rsaA.publicKey.export({ format: 'pem', type: 'spki' }).toString()),
      null: rig.file('null'),
      'no keys': rig.file({}),
      'keys is empty': rig.file({ keys: [] }),
      'keys is not an array': rig.file({ keys: good }),
      'an array without keys': rig.file([good]),
      'one key without keys': rig.file(good),
      'a key without anything': rig.file({ keys: [{}] }),
      'a key without n': rig.file({ keys: [good, incomplete] }),
      'private RSA key': rig.file({ keys: [privateJwkOf(rsaA)] }),
      'private EC key after a public one': rig.file({ keys: [good, privateJwkOf(ecP256)] }),
      'private Ed25519 key before a public one': rig.file({ keys: [privateJwkOf(edKey), good] }),
      oct: rig.file({ keys: [{ kty: 'oct', k: secret, kid: 'o' }] }),
      'oct after a public one': rig.file({ keys: [good, { kty: 'oct', k: secret, alg: 'HS256', kid: 'o' }] }),
    };
    const values = [secret, ...[rsaA, ecP256, edKey].map((pair) => String(privateJwkOf(pair)['d']))];
    for (const [label, file] of Object.entries(files)) {
      const written = await rig.refused(rig.auth({ [KEYS]: file }), label);
      expect(written, label).toContain(KEYS);
      for (const value of values) expect(written.includes(value.slice(0, 20)), label).toBe(false);
    }
  });

  it('F-003/AC-33 F-003/AC-54 ローカルポリシーを読めない・形が違う・パスが絶対か .. を含むなら、起動を中止する', async () => {
    const policy = (changes: Json): string => rig.file({ version: 'v1', scopes: { a: ['docs'] }, ...changes });
    const files: Record<string, string> = {
      'no such file': path.join(rig.root, 'none.json'),
      directory: rig.root,
      empty: rig.file(''),
      'not JSON': rig.file('version: v1'),
      null: rig.file('null'),
      array: rig.file([]),
      'no version': rig.file({ scopes: { a: ['docs'] } }),
      'empty version': policy({ version: '' }),
      'version is a number': policy({ version: 1 }),
      'no scopes': rig.file({ version: 'v1' }),
      'scopes is null': policy({ scopes: null }),
      'scopes is an array': policy({ scopes: [['docs']] }),
      'scopes is a string': policy({ scopes: 'docs' }),
      'folder is a string': policy({ scopes: { a: 'docs' } }),
      'folder is null': policy({ scopes: { a: null } }),
      'folder is an object': policy({ scopes: { a: { path: 'docs' } } }),
      'one is not a string': policy({ scopes: { a: ['docs', 1] } }),
      'only the second scope is wrong': policy({ scopes: { a: ['docs'], b: [null] } }),
    };
    for (const folder of ['/docs', '/', '\\docs', 'C:/docs', 'c:\\docs', '\\\\server\\share', '..', '../docs', 'docs/..', 'docs/../other', 'docs\\..\\other', '..\\docs']) {
      files[`folder ${folder}`] = policy({ scopes: { a: ['docs', folder] } });
    }
    for (const [label, file] of Object.entries(files)) expect(await rig.refused(rig.auth({ [POLICY]: file }), label), label).toContain(POLICY);
  });

  it('F-003/AC-54 起動の中止の知らせは、変数の名前に加えて理由も書く。ファイルの中身は書かない', async () => {
    const secret = 'c2VjcmV0LXZhbHVlLW9mLXRoZS1rZXk';
    const cannotRead = /ファイルを読め/;
    const notJson = /JSON/;
    const notPublic = /公開鍵でない/;
    const scopes = { 総務の閲覧: ['docs'] };
    const cases: [name: string, label: string, file: string, reason: RegExp][] = [];
    for (const name of [KEYS, POLICY]) {
      cases.push(
        [name, 'no such file', path.join(rig.root, 'none.json'), cannotRead],
        [name, 'directory', rig.root, cannotRead],
        [name, 'empty', rig.file(''), notJson],
        [name, 'broken JSON', rig.file(`{ "k": "${secret}", ${secret}`), notJson],
      );
    }
    cases.push(
      [KEYS, 'private key', rig.file({ keys: [jwkOf(ecP256), privateJwkOf(edKey)] }), notPublic],
      [KEYS, 'shared secret', rig.file({ keys: [jwkOf(ecP256), { kty: 'oct', k: secret }] }), notPublic],
      [POLICY, 'no version', rig.file({ scopes }), /version/],
      [POLICY, 'empty version', rig.file({ version: '', scopes }), /version/],
      [POLICY, 'no scopes', rig.file({ version: 'v1' }), /scopes/],
      [POLICY, 'scopes is an array', rig.file({ version: 'v1', scopes: [] }), /scopes/],
      [POLICY, 'folder that is not a list', rig.file({ version: 'v1', scopes: { ...scopes, 人事の閲覧: 'docs' } }), /人事の閲覧/],
      [POLICY, 'folder outside', rig.file({ version: 'v1', scopes: { ...scopes, 人事の閲覧: ['docs', '../other'] } }), /人事の閲覧/],
      [POLICY, 'absolute folder', rig.file({ version: 'v1', scopes: { ...scopes, 人事の閲覧: ['/docs'] } }), /人事の閲覧/],
    );
    for (const [name, label, file, reason] of cases) {
      const written = await rig.refused(rig.auth({ [name]: file }), label);
      expect(written, `${name} ${label}`).toContain(name);
      expect(written, `${name} ${label}`).toMatch(reason);
      // Only the reason that applies, so that the reader is not misled
      for (const another of [cannotRead, notJson, notPublic, /総務の閲覧/]) {
        if (another !== reason) expect(written, `${name} ${label}`).not.toMatch(another);
      }
      for (const value of [secret, String(privateJwkOf(edKey)['d'])]) expect(written.includes(value.slice(0, 16)), `${name} ${label}`).toBe(false);
    }
    // Two reasons at the same time: both are told
    const both = await rig.refused(rig.auth({ [KEYS]: path.join(rig.root, 'none.json'), [POLICY]: rig.file({ scopes }) }), 'both');
    for (const expected of [KEYS, cannotRead, POLICY, /version/]) expect(both).toMatch(expected);
  });

  it('F-003/AC-57 標準入出力の MCP として起動されたら、起動を中止して理由を書く。標準出力には何も書かない', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const written = await rig.refused(rig.auth(), 'stdio', { argv: ['--mcp-stdio'], stdio: { stdin, stdout } });
    expect(written).toContain(AUTH);
    expect(stdout.read()).toBeNull();
  });
});
