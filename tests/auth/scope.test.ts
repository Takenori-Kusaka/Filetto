import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { contentHashOf } from '../../src/derived/index.js';
import type { ExtractionResult } from '../../src/extract/index.js';
import { start } from '../../src/server/index.js';
import type { Running, StartOptions } from '../../src/server/index.js';

// Every start opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type Json = Record<string, unknown>;

const CLAIMS = 'https://filetto.example/claims';
const NOW = new Date('2031-05-06T07:08:09.000Z');
const OLD = new Date('2026-01-02T03:04:05.000Z');
const WAIT = { timeout: 15_000, interval: 10 };
const HOUR = 3_600_000;
const POLICY_VERSION = 'policy-2031-05';
const SUB = 'subject-1d7e40-must-not-be-written';
/** Not in CP932, and no Japanese form: the file gets the note 'glyph-remaining' */
const REMAINING = '\u{20BB7}';

/**
 * Everything outside the scopes `sales` and `deep` has one of these in its path or its content.
 * No answer to a limited token may contain them; `send` checks it for every request of this file.
 */
const OUTSIDE = /機密|経理|営業部|hush/;

const POLICY = {
  version: POLICY_VERSION,
  scopes: { everything: [''], sales: ['営業'], deep: ['部門/東/第一'], overlapping: ['営業', '営業/子'], nothing: [], linked: ['営業/近道'] },
};

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');

function token(claim: Json | undefined): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload = { iss: 'issuer', aud: 'filetto', exp: NOW.getTime() / 1000 + 600, sub: SUB, ...(claim ?? {}) };
  const data = `${encode({ alg: 'EdDSA', kid: 'k' })}.${encode(payload)}`;
  return `${data}.${crypto.sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
}
const scoped = (...scope: string[]): string => token({ [CLAIMS]: { sub_kind: 'human', scope } });

const ALL = scoped('everything');
const SALES = scoped('sales');
const DEEP = scoped('deep');
const SALES_AND_ALL = scoped('sales', 'everything');
const UNLIMITED: readonly string[] = [ALL, SALES_AND_ALL];

// ---------------------------------------------------------------- the server

class Rig {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-f003-scope-')));
  readonly sourceDir = path.join(this.root, 'source');
  readonly stderr: string[] = [];
  private readonly runnings: Running[] = [];
  private readonly results = new Map<string, () => Promise<ExtractionResult>>();
  private readonly cleanups: (() => void)[] = [];
  /** While it is set, the first extraction (the warm-up) waits for it, and the first scan does not begin */
  hold: Promise<void> | undefined;

  constructor() {
    fs.mkdirSync(this.sourceDir);
  }

  put(relativePath: string, content: string): void {
    const target = path.join(this.sourceDir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.utimesSync(target, OLD, OLD);
  }

  extracts(content: string, result: ExtractionResult | (() => Promise<ExtractionResult>)): void {
    this.results.set(contentHashOf(Buffer.from(content)), typeof result === 'function' ? result : async () => result);
  }

  /** A junction on Windows (needs no privilege), a symbolic link elsewhere */
  link(relativePath: string, target: string): void {
    fs.symlinkSync(path.resolve(this.sourceDir, target), path.join(this.sourceDir, relativePath), 'junction');
  }

  onDispose(cleanup: () => void): void {
    this.cleanups.push(cleanup);
  }

  async run(env: Readonly<Record<string, string>> = {}, scanIntervalMs = HOUR, overrides: Partial<StartOptions> = {}): Promise<Running> {
    const keys = path.join(this.root, 'keys.json');
    const policy = path.join(this.root, 'policy.json');
    fs.writeFileSync(keys, JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k' }] }));
    fs.writeFileSync(policy, JSON.stringify(POLICY));
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: this.sourceDir,
        FILETTO_LORE_PATH: path.join(this.root, 'lore'),
        FILETTO_TRASH_PATH: path.join(this.root, 'trash'),
        FILETTO_DERIVED_PATH: path.join(this.root, 'derived'),
        FILETTO_AUTH: 'on',
        FILETTO_AUTH_PUBLIC_KEYS_PATH: keys,
        FILETTO_AUTH_ISSUER: 'issuer',
        FILETTO_AUTH_AUDIENCE: 'filetto',
        FILETTO_AUTH_POLICY_PATH: policy,
        ...env,
      },
      stderr: { write: (text: string) => this.stderr.push(text) },
      listen: false,
      clock: () => NOW,
      ingestion: {
        scanIntervalMs,
        parts: {
          openExtractor: () => ({
            versions: { extractor: 'fake 1' },
            extract: async ({ content }) => {
              await this.hold;
              const known = this.results.get(contentHashOf(content));
              if (known !== undefined) return await known();
              return { status: 'ok', segments: [{ text: Buffer.from(content).toString('utf8'), position: null }], usedOcr: false, durationMs: 1 };
            },
            close: async () => undefined,
          }),
          ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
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
      ...overrides,
    });
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${this.stderr.join('')}`);
    this.runnings.push(result.running);
    if (this.hold === undefined) await result.running.ingestion?.settled();
    return result.running;
  }

  /** Runs SQL on the ledger through a connection of its own */
  sql<T extends object>(query: string, ...params: (string | number | null)[]): T[] {
    const db = new DatabaseSync(path.join(this.root, 'lore', 'filetto.db'));
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      return db.prepare(query).all(...params).map((row) => ({ ...row }) as T);
    } finally {
      db.close();
    }
  }

  /** The stable ID of a file. The table exists since F-001; search cannot name files that were not extracted */
  idOf(relativePath: string): string {
    const row = this.sql<{ file_key: string }>('SELECT file_key FROM file_keys WHERE path = ?', relativePath)[0];
    if (row === undefined) throw new Error(`no stable ID for ${relativePath}`);
    return row.file_key;
  }

  audit(): AuditRow[] {
    return this.sql<AuditRow>('SELECT * FROM access_audit ORDER BY seq');
  }

  /** Every file and directory of the source and of the trash, with the contents */
  disk(): string[] {
    return ['source', 'trash'].flatMap((top) =>
      fs
        .readdirSync(path.join(this.root, top), { recursive: true })
        .map(String)
        .map((name) => {
          const target = path.join(this.root, top, name);
          return `${top}/${name} ${fs.statSync(target).isFile() ? contentHashOf(fs.readFileSync(target)) : 'directory'}`;
        })
        .sort(),
    );
  }

  async dispose(): Promise<void> {
    for (const cleanup of this.cleanups) cleanup();
    for (const running of this.runnings) await running.close().catch(() => undefined);
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

interface AuditRow {
  readonly seq: number;
  readonly at: string;
  readonly via: string;
  readonly route: string;
  readonly policy_version: string;
  readonly decision: string;
}

// ---------------------------------------------------------------- requests

interface Call {
  readonly method: string;
  readonly target: string;
  readonly body?: unknown;
}
interface Answer {
  readonly status: number;
  readonly text: string;
}

const get = (target: string): Call => ({ method: 'GET', target });
const query = (values: Readonly<Record<string, string | number>>): string => new URLSearchParams(Object.entries(values).map(([name, value]) => [name, String(value)])).toString();
const tool = (name: string, args: Json): Call => ({ method: 'POST', target: '/mcp', body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });

/** Sends, and checks that nothing from outside the scope is in the answer (unless the token may see everything). */
async function send(running: Running, jwt: string, call: Call): Promise<Answer> {
  const response = await running.handle(
    new Request(`http://localhost${call.target}`, {
      method: call.method,
      headers: { authorization: `Bearer ${jwt}`, ...(call.body === undefined ? {} : { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }) },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
    }),
  );
  const answer = { status: response.status, text: await response.text() };
  if (!UNLIMITED.includes(jwt)) {
    const headers = decodeURIComponent(JSON.stringify([...response.headers]));
    expect(OUTSIDE.exec(`${answer.text} ${headers}`)?.[0], `${call.method} ${decodeURIComponent(call.target)} ${JSON.stringify(call.body ?? '')} leaks: ${answer.text.slice(0, 500)}`).toBeUndefined();
  }
  return answer;
}

async function ok<T = Json>(running: Running, jwt: string, call: Call): Promise<T> {
  const { status, text } = await send(running, jwt, call);
  expect(status, `${call.method} ${call.target}: ${text}`).toBe(200);
  return JSON.parse(text) as T;
}

/** A tool that must succeed. Returns its structuredContent */
async function okTool<T = Json>(running: Running, jwt: string, name: string, args: Json): Promise<T> {
  const message = await ok<{ result?: { isError?: boolean; structuredContent: T } }>(running, jwt, tool(name, args));
  expect(message.result?.isError ?? false, JSON.stringify(message)).toBe(false);
  return message.result?.structuredContent as T;
}

interface SearchBody {
  readonly pending: number;
  readonly failed: number;
  readonly unprocessed: readonly { path: string; reason: string }[];
  readonly hits: readonly { text: string; score: number; notes: readonly { code: string; message: string }[]; files: readonly { id: string; name: string; path: string }[] }[];
}
interface Listing {
  readonly entries: readonly { name: string; path: string; kind: string; modifiedAt: string }[];
}
interface History {
  readonly items: readonly { pathBefore: string; pathAfter: string | null }[];
}
interface TrashBody {
  readonly items: readonly { id: string; originalPath: string }[];
}

const files = (folder: string): Call => get(`/api/files?${query({ path: folder })}`);
const search = (q: string, limit?: number): Call => get(`/api/search?${query({ q, ...(limit === undefined ? {} : { limit }) })}`);
const names = async (running: Running, jwt: string, folder: string): Promise<string[]> => (await ok<Listing>(running, jwt, files(folder))).entries.map((entry) => entry.name).sort();
const pathsOf = (body: SearchBody): string[][] => body.hits.map((hit) => hit.files.map((file) => file.path));

// ---------------------------------------------------------------- every route and every tool

/** What the probes need to know about the prepared files */
interface World {
  readonly rig: Rig;
  /** path before the deletion → id in the trash */
  readonly trashed: ReadonlyMap<string, string>;
  readonly versionOf: (relativePath: string) => string;
}

/** A request for something outside the scope, and one for something that does not exist: the answers must be the same */
interface Pair {
  readonly label: string;
  readonly outside: Call;
  readonly missing: Call;
  /** The decision of the audit. Left out where the contract does not say it */
  readonly decision?: 'out-of-scope';
}

interface Probe {
  /** The parameters in the definition. A new parameter must be considered here */
  readonly params: readonly string[];
  /** Empty for the routes that cannot point at anything: their contents are examined in the second part of this file */
  readonly pairs: (world: World) => readonly Pair[];
  /** The same operation inside the scope: it must work */
  readonly inside: (world: World) => Call;
}

const out = (label: string, outside: Call, missing: Call): Pair => ({ label, outside, missing, decision: 'out-of-scope' });
/** Read as text, some odd spellings are names inside the scope that do not exist. The audit may then say 'allowed' */
const spelled = (spelling: string, outside: Call, missing: Call): Pair => (/^営業\/\.\.( |\.|%)/.test(spelling) ? { label: spelling, outside, missing } : out(spelling, outside, missing));
const none = (): Pair[] => [];

/** Ways to write the path of one file that is outside */
const SPELLINGS = (target: string): string[] => [
  target,
  `./${target}`,
  target.replace('/', '//'),
  target.replaceAll('/', '\\'),
  `営業/../${target}`,
  `営業\\..\\${target.replaceAll('/', '\\')}`,
  `営業/./子/../../${target}`,
  `営業/無い/../../${target}`,
];
/** Names that a file system could read as the same file, or as the parent directory */
const ODD_SPELLINGS = (target: string): string[] => [`${target}.`, `${target} `, `${target}::$DATA`, `${target}/`, `${target}/x`, `営業/.. /${target}`, `営業/.../${target}`, `営業/..%2F${target}`, `営業 /../${target}`];

const move = (from: string, to: string): Call => ({ method: 'POST', target: '/api/files/move', body: { from, to } });
const remove = (target: string): Call => ({ method: 'DELETE', target: `/api/files?${query({ path: target })}` });
const restore = (id: string): Call => ({ method: 'POST', target: `/api/trash/${encodeURIComponent(id)}/restore` });
const document = (id: string, rest: string): Call => ({ method: rest === 'views' ? 'POST' : 'GET', target: `/api/documents/${encodeURIComponent(id)}/${rest}` });

/** The first pair is also sent with a token that may see everything, and must then succeed. So its target is used once only */
const deletions = (target: string, call: (path: string) => Call): Pair[] => [
  ...[target, ...SPELLINGS('経理/x.txt').slice(1), ...ODD_SPELLINGS('経理/x.txt'), '営業部/x.txt', '機密.txt', '経理', '経理/奥機密', '経理/無い.txt', '無い.txt', '営業部', '営業/../営業部/x.txt'].map((spelling) =>
    spelled(spelling, call(spelling), call('営業/無い.txt')),
  ),
];

const moves = (from: string, call: (from: string, to: string) => Call): Pair[] => {
  const missing = call('営業/無い.txt', '営業/新.txt');
  return [
    out('outside to outside', call(from, `${from}.moved`), missing),
    out('outside to inside', call('経理/x.txt', '営業/盗.txt'), missing),
    out('outside to an existing file inside', call('経理/x.txt', '営業/x.txt'), missing),
    out('similar name to inside', call('営業部/x.txt', '営業/盗.txt'), missing),
    out('a folder outside', call('経理', '営業/経理'), missing),
    ...SPELLINGS('経理/x.txt').map((spelling) => out(`${spelling} to inside`, call(spelling, '営業/盗.txt'), missing)),
    ...SPELLINGS('経理/新.txt').map((spelling) => out(`inside to ${spelling}`, call('営業/x.txt', spelling), missing)),
    out('inside to an existing file outside', call('営業/x.txt', '経理/x.txt'), missing),
    out('inside to an existing folder outside', call('営業/x.txt', '経理'), missing),
    out('inside to a folder that would be made', call('営業/x.txt', '新機密/深い/x.txt'), missing),
    out('inside to a similar name', call('営業/x.txt', '営業部/新.txt'), missing),
    out('inside to the root', call('営業/x.txt', '新.txt'), missing),
    out('missing to an existing file outside', call('営業/無い.txt', '経理/x.txt'), missing),
  ];
};

const reads = (world: World, call: (id: string, range?: Record<string, string | number>) => Call, ranges: readonly Record<string, string | number>[]): Pair[] =>
  ['経理/x.txt', '営業部/x.txt', '機密.txt', '経理/長い.txt', '経理/失敗.txt', '経理/対象外.bin'].flatMap((target) =>
    ranges.map((range) => out(`${target} ${JSON.stringify(range)}`, call(world.rig.idOf(target), range), call('no-such-id', range))),
  );

const trashPairs = (world: World, first: string, call: (id: string) => Call): Pair[] =>
  [first, '経理/戻せない.txt', '営業部/捨てた.txt'].map((target) => out(target, call(world.trashed.get(target) ?? ''), call('no-such-item')));

const ranged = (rest: string) => (id: string, range: Record<string, string | number> = {}): Call => document(id, Object.keys(range).length === 0 ? rest : `${rest}?${query(range)}`);

const SMALL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAUSURBVAiZY2RgYPjPwMDAwMQABQAOKAEDtjjK0wAAAABJRU5ErkJggg==', 'base64');
/** Puts a file that only one row of the table needs, with its stable ID (the scan has already ended). Returns the ID */
const placed = ({ rig }: World, relativePath: string, content: string | Uint8Array): string => {
  fs.writeFileSync(path.join(rig.sourceDir, relativePath), content);
  rig.sql('INSERT INTO file_keys(path, file_key) VALUES(?, ?)', relativePath, crypto.randomUUID());
  return rig.idOf(relativePath);
};
/** `placed`, with a PDF kept as the result of its conversion */
const converted = (world: World, relativePath: string, content: string): string => {
  fs.writeFileSync(path.join(world.rig.root, 'derived', 'previews', `${crypto.createHash('sha256').update(content).digest('hex')}.pdf`), '%PDF-');
  return placed(world, relativePath, content);
};

const ROUTES: Readonly<Record<string, Probe | 'open'>> = {
  'GET /api/health': 'open',
  'GET /api/openapi.json': 'open',
  'GET /api/files': {
    params: ['include', 'path'],
    pairs: () =>
      [...SPELLINGS('経理/奥機密'), ...ODD_SPELLINGS('経理/奥機密'), '経理', '営業部', '経理/x.txt', '機密.txt', '営業/../営業部', '経理/無い'].map((target) => spelled(target, files(target), files('営業/無い'))),
    inside: () => files('営業'),
  },
  'DELETE /api/files': { params: ['path'], pairs: () => deletions('経理/消す1.txt', remove), inside: () => remove('営業/消す1.txt') },
  'POST /api/files/move': { params: ['from', 'to'], pairs: () => moves('経理/動かす1.txt', move), inside: () => move('営業/動かす1.txt', '営業/子/動かした1.txt') },
  // Nothing inside the scope is "not found" when it is to be made, so these two have no pairs. tests/auth/scope-create-http.test.ts points them outside
  'POST /api/folders': { params: ['path'], pairs: none, inside: () => ({ method: 'POST', target: '/api/folders', body: { path: '営業/作った' } }) },
  'POST /api/files/content': { params: ['path'], pairs: none, inside: () => ({ method: 'POST', target: `/api/files/content?${query({ path: '営業/送った.bin' })}` }) },
  'POST /api/files/copy': {
    params: ['from', 'to'],
    pairs: () => moves('経理/x.txt', (from, to) => ({ method: 'POST', target: '/api/files/copy', body: { from, to } })),
    inside: () => ({ method: 'POST', target: '/api/files/copy', body: { from: '営業/子/x.txt', to: '営業/子/写した.txt' } }),
  },
  'GET /api/trash': { params: [], pairs: none, inside: () => get('/api/trash') },
  'POST /api/trash/{id}/restore': {
    params: ['id'],
    pairs: (world) => trashPairs(world, '経理/戻す1.txt', restore),
    inside: (world) => restore(world.trashed.get('営業/戻す1.txt') ?? ''),
  },
  // The folders are made here, so that no other row meets them
  'POST /api/folders/move': {
    params: ['from', 'to'],
    pairs: ({ rig }) => {
      rig.put('経理/動かすフォルダー/x.txt', 'hushword folder');
      const call = (from: string, to: string): Call => ({ method: 'POST', target: '/api/folders/move', body: { from, to } });
      return [...moves('経理/動かすフォルダー', call), out('a folder inside to outside', call('営業/子', '経理/新'), call('営業/無い', '営業/新'))];
    },
    inside: ({ rig }) => {
      rig.put('営業/動かすフォルダー/x.txt', 'insideword folder');
      return { method: 'POST', target: '/api/folders/move', body: { from: '営業/動かすフォルダー', to: '営業/動かしたフォルダー' } };
    },
  },
  'DELETE /api/folders': {
    params: ['path'],
    pairs: ({ rig }) => {
      rig.put('経理/消すフォルダー/x.txt', 'hushword folder');
      return deletions('経理/消すフォルダー', (target) => ({ method: 'DELETE', target: `/api/folders?${query({ path: target })}` }));
    },
    inside: ({ rig }) => {
      rig.put('営業/消すフォルダー/x.txt', 'insideword folder');
      return { method: 'DELETE', target: `/api/folders?${query({ path: '営業/消すフォルダー' })}` };
    },
  },
  'GET /api/history': { params: ['limit'], pairs: none, inside: () => get('/api/history?limit=5') },
  'GET /api/versions': {
    params: ['path'],
    pairs: () =>
      [...SPELLINGS('経理/x.txt'), ...ODD_SPELLINGS('経理/x.txt'), '営業部/x.txt', '機密.txt', '経理', '経理/無い.txt'].map((target) =>
        spelled(target, get(`/api/versions?${query({ path: target })}`), get(`/api/versions?${query({ path: '営業/無い.txt' })}`)),
      ),
    inside: () => get(`/api/versions?${query({ path: '営業/x.txt' })}`),
  },
  'GET /api/versions/{versionId}': {
    params: ['path', 'versionId'],
    pairs: (world) => {
      const at = (versionId: string, target: string): Call => get(`/api/versions/${encodeURIComponent(versionId)}?${query({ path: target })}`);
      const id = world.versionOf('経理/x.txt');
      return [
        ...[...SPELLINGS('経理/x.txt'), ...ODD_SPELLINGS('経理/x.txt')].map((target) => spelled(target, at(id, target), at('no-such-version', '営業/無い.txt'))),
        out('no such version of a file outside', at('no-such-version', '経理/x.txt'), at('no-such-version', '営業/無い.txt')),
      ];
    },
    inside: (world) => get(`/api/versions/${encodeURIComponent(world.versionOf('営業/x.txt'))}?${query({ path: '営業/x.txt' })}`),
  },
  'GET /api/readiness': { params: [], pairs: none, inside: () => get('/api/readiness') },
  'GET /api/search': { params: ['include', 'limit', 'q'], pairs: none, inside: () => search('insideword', 5) },
  'GET /api/documents/{id}/text': {
    params: ['id', 'length', 'revision', 'start'],
    pairs: (world) => reads(world, ranged('text'), [{}, { start: 0, length: 1 }, { start: 100_000 }, { revision: 'another' }]),
    inside: (world) => document(world.rig.idOf('営業/x.txt'), 'text'),
  },
  'GET /api/documents/{id}/content': {
    params: ['id', 'revision'],
    pairs: (world) => reads(world, ranged('content'), [{}, { revision: 'another' }]),
    inside: (world) => document(world.rig.idOf('営業/x.txt'), 'content'),
  },
  // The result of a conversion is put there beforehand, so that LibreOffice is not needed
  'GET /api/documents/{id}/pdf': {
    params: ['id', 'revision'],
    pairs: (world) => [out('経理/文書.doc', document(converted(world, '経理/文書.doc', 'hushword document'), 'pdf'), document('no-such-id', 'pdf')), ...reads(world, ranged('pdf'), [{}, { revision: 'another' }])],
    inside: (world) => document(converted(world, '営業/文書.doc', 'insideword document'), 'pdf'),
  },
  'GET /api/documents/{id}/thumbnail': {
    params: ['id', 'revision'],
    pairs: (world) => [out('経理/絵.png', document(placed(world, '経理/絵.png', SMALL_PNG), 'thumbnail'), document('no-such-id', 'thumbnail')), ...reads(world, ranged('thumbnail'), [{}, { revision: 'another' }])],
    inside: (world) => document(placed(world, '営業/絵.png', SMALL_PNG), 'thumbnail'),
  },
  'POST /api/documents/{id}/views': {
    params: ['id'],
    pairs: (world) => reads(world, (id) => document(id, 'views'), [{}]),
    inside: (world) => document(world.rig.idOf('営業/x.txt'), 'views'),
  },
};

const TOOLS: Readonly<Record<string, Probe>> = {
  delete_file: { params: ['path'], pairs: () => deletions('経理/消す2.txt', (target) => tool('delete_file', { path: target })), inside: () => tool('delete_file', { path: '営業/消す2.txt' }) },
  move_file: {
    params: ['from', 'to'],
    pairs: () => moves('経理/動かす2.txt', (from, to) => tool('move_file', { from, to })),
    inside: () => tool('move_file', { from: '営業/動かす2.txt', to: '営業/子/動かした2.txt' }),
  },
  restore_file: {
    params: ['id'],
    pairs: (world) => trashPairs(world, '経理/戻す2.txt', (id) => tool('restore_file', { id })),
    inside: (world) => tool('restore_file', { id: world.trashed.get('営業/戻す2.txt') }),
  },
  list_trash: { params: [], pairs: none, inside: () => tool('list_trash', {}) },
  search_documents: { params: ['include', 'limit', 'query'], pairs: none, inside: () => tool('search_documents', { query: 'insideword' }) },
  read_document: {
    params: ['id', 'length', 'revision', 'start'],
    pairs: (world) => reads(world, (id, range = {}) => tool('read_document', { id, ...range }), [{}, { start: 0, length: 1 }, { start: 100_000 }, { revision: 'another' }]),
    inside: (world) => tool('read_document', { id: world.rig.idOf('営業/x.txt') }),
  },
};

describe('すべての経路とツールで、範囲の外を指しても、無いものを指したときと同じ', () => {
  let rig: Rig;
  let running: Running;
  let world: World;

  beforeAll(async () => {
    rig = new Rig();
    const both = ['x', '消す1', '消す2', '動かす1', '動かす2', '戻す1', '戻す2'];
    for (const name of both) {
      rig.put(`営業/${name}.txt`, `insideword ${name}`);
      rig.put(`経理/${name}.txt`, `hushword ${name}`);
    }
    rig.put('営業/子/x.txt', 'insideword child');
    rig.put('営業部/x.txt', 'hushword similar');
    rig.put('営業部/捨てた.txt', 'hushword similar deleted');
    rig.put('経理/戻せない.txt', 'hushword occupied');
    rig.put('経理/奥機密/x.txt', 'hushword deep');
    rig.put('機密.txt', 'hushword root');
    rig.put('経理/長い.txt', `hushword ${'long '.repeat(100)}`);
    rig.extracts('hush failed', { status: 'failed', reason: 'timeout', message: 'for the test', durationMs: 1 });
    rig.put('経理/失敗.txt', 'hush failed');
    rig.extracts('hush unsupported', { status: 'unsupported' });
    rig.put('経理/対象外.bin', 'hush unsupported');
    running = await rig.run({ FILETTO_TEXT_LIMIT_CHARACTERS: '100' });

    const trashed = new Map<string, string>();
    for (const target of ['営業/戻す1.txt', '営業/戻す2.txt', '経理/戻す1.txt', '経理/戻す2.txt', '経理/戻せない.txt', '営業部/捨てた.txt']) {
      trashed.set(target, (await ok<{ id: string }>(running, ALL, remove(target))).id);
    }
    // Restoring this one would be a conflict (409)
    rig.put('経理/戻せない.txt', 'hushword new');

    const versions = new Map<string, string>();
    for (const target of ['営業/x.txt', '経理/x.txt']) {
      const body = await ok<{ versions: { versionId: string }[] }>(running, ALL, get(`/api/versions?${query({ path: target })}`));
      versions.set(target, body.versions[0]?.versionId ?? '');
    }
    world = { rig, trashed, versionOf: (target) => versions.get(target) ?? '' };
  });

  afterAll(async () => {
    await rig.dispose();
  });

  it('F-003/AC-25 この試験の表は、OpenAPI の文書の経路と引数、MCP の tools/list のツールと引数の全部を持つ(足したら、ここにも足す)', async () => {
    interface Operation {
      readonly parameters?: readonly { name: string }[];
      readonly requestBody?: { content: Record<string, { schema: { properties?: Json } }> };
    }
    const { paths } = await ok<{ paths: Record<string, Record<string, Operation>> }>(running, ALL, get('/api/openapi.json'));
    const documented = Object.entries(paths).flatMap(([route, methods]) =>
      Object.entries(methods).map(([method, operation]) => {
        const body = Object.values(operation.requestBody?.content ?? {}).flatMap(({ schema }) => Object.keys(schema.properties ?? {}));
        return [`${method.toUpperCase()} ${route}`, [...(operation.parameters ?? []).map((parameter) => parameter.name), ...body].sort()] as const;
      }),
    );
    expect(Object.fromEntries(documented)).toEqual(Object.fromEntries(Object.entries(ROUTES).map(([key, probe]) => [key, probe === 'open' ? [] : probe.params])));

    const { result } = await ok<{ result: { tools: { name: string; inputSchema: { properties?: Json } }[] } }>(running, SALES, { method: 'POST', target: '/mcp', body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
    expect(Object.fromEntries(result.tools.map((entry) => [entry.name, Object.keys(entry.inputSchema.properties ?? {}).sort()]))).toEqual(
      Object.fromEntries(Object.entries(TOOLS).map(([name, probe]) => [name, probe.params])),
    );
    // Resources and prompts would be further ways out
    for (const method of ['resources/list', 'resources/templates/list', 'prompts/list']) {
      const { text } = await send(running, SALES, { method: 'POST', target: '/mcp', body: { jsonrpc: '2.0', id: 1, method, params: {} } });
      expect(JSON.parse(text), method).toMatchObject({ error: { code: -32601 } });
    }
  });

  const probes = [
    ...Object.entries(ROUTES).flatMap(([name, probe]) => (probe === 'open' ? [] : [{ name, probe, via: 'rest', route: name }])),
    ...Object.entries(TOOLS).map(([name, probe]) => ({ name, probe, via: 'mcp', route: 'POST /mcp' })),
  ];

  it.each(probes)('F-003/AC-25 F-003/AC-26 F-003/AC-34 F-003/AC-56 $name', async ({ probe, via, route }) => {
    const pairs = probe.pairs(world);
    const isError = ({ status, text }: Answer): boolean => (via === 'mcp' ? text.includes('"isError":true') : status === 404);
    const disk = rig.disk();
    const uses = (): number => rig.sql('SELECT seq FROM document_uses').length;
    const usesBefore = uses();
    /** Sends one request, and checks the one row that it adds to the audit */
    const audited = async (jwt: string, call: Call, label: string, decision: string | undefined): Promise<Answer> => {
      const before = rig.audit().length;
      const answer = await send(running, jwt, call);
      const added = rig.audit().slice(before);
      expect(added.map(({ seq: _seq, ...row }) => row), label).toEqual([{ at: NOW.toISOString(), via, route, policy_version: POLICY_VERSION, decision: decision ?? expect.any(String) }]);
      return answer;
    };

    for (const { label, outside, missing } of pairs) {
      const expected = await send(running, SALES, missing);
      expect(isError(expected), `${label}: the reference must be a "not found": ${expected.text}`).toBe(true);
      expect(await send(running, SALES, outside), label).toEqual(expected);
      if (outside.method === 'GET') {
        const [head, reference] = [await send(running, SALES, { ...outside, method: 'HEAD' }), await send(running, SALES, { ...missing, method: 'HEAD' })];
        expect(head, `HEAD ${label}`).toEqual(reference);
      }
    }
    expect(rig.disk(), 'nothing was moved, deleted or made').toEqual(disk);
    expect(uses(), 'nothing was recorded as read').toBe(usesBefore);

    for (const { label, outside, missing, decision } of pairs) {
      await audited(SALES, outside, label, decision);
      await audited(SALES, missing, `${label} (missing)`, 'allowed');
    }


    // The same operation works inside the scope
    const inside = await audited(SALES, probe.inside(world), 'inside', 'allowed');
    expect(inside.status, inside.text).toBeGreaterThanOrEqual(200);
    expect(inside.status, inside.text).toBeLessThan(300);
    expect(inside.text).not.toContain('"isError":true');
    // And the target outside is really there: a token that may see everything reaches it
    const first = pairs[0];
    if (first !== undefined) {
      const reached = await audited(ALL, first.outside, 'everything', 'allowed');
      expect(reached.status, reached.text).toBeLessThan(300);
      expect(reached.text).not.toContain('"isError":true');
    }
  });

  it('F-003/AC-25 F-003/AC-56 移動の先が原本ディレクトリの外なら、元が範囲の外でも、無いファイルでも、同じ応答(outside-root)で、何も動かない(REST と MCP)', async () => {
    const disk = rig.disk();
    const above = fs.readdirSync(rig.root).sort();
    const sources = ['営業/無い.txt', '営業/x.txt', '経理/x.txt', '営業部/x.txt', '機密.txt', '経理', '経理/無い.txt', '無い.txt', '営業/../経理/x.txt', '営業\\..\\経理\\x.txt'];
    for (const to of ['../x', '../x.txt', '..', '営業/../../x', '..\\x', '/x', 'C:/x']) {
      const rest = await send(running, SALES, move('営業/無い.txt', to));
      expect(rest.status, to).toBe(400);
      expect(JSON.parse(rest.text), to).toMatchObject({ error: { code: 'outside-root' } });
      const viaTool = (from: string): Call => tool('move_file', { from, to });
      const mcp = await send(running, SALES, viaTool('営業/無い.txt'));
      expect(JSON.parse(mcp.text), to).toMatchObject({ result: { isError: true, structuredContent: { error: { code: 'outside-root' } } } });
      for (const from of sources) {
        expect(await send(running, SALES, move(from, to)), `${from} to ${to}`).toEqual(rest);
        expect(await send(running, SALES, viaTool(from)), `${from} to ${to} (mcp)`).toEqual(mcp);
      }
    }
    expect(rig.disk()).toEqual(disk);
    expect(fs.readdirSync(rig.root).sort()).toEqual(above);
  });

  it('F-003/AC-25 範囲の外のファイルをゴミ箱へ移した後も、その安定 ID・バージョンは、無いときと同じ', async () => {
    rig.put('経理/後で消す.txt', 'hushword later');
    const id = rig.idOf('経理/x.txt');
    const { id: item } = await ok<{ id: string }>(running, ALL, remove('経理/x.txt'));
    expect(await send(running, SALES, document(id, 'text'))).toEqual(await send(running, SALES, document('no-such-id', 'text')));
    expect(await send(running, SALES, document(item, 'text'))).toEqual(await send(running, SALES, document('no-such-id', 'text')));
    expect(await send(running, SALES, restore(id))).toEqual(await send(running, SALES, restore('no-such-item')));
  });

  it('F-003/AC-25 F-003/AC-26 F-003/AC-55 範囲の外と中の間を動かすと、検索・一覧・本文・バージョン・履歴の見え方が、その場で変わる', async () => {
    const id = rig.idOf('営業/x.txt');
    const seen = async (): Promise<Json> => ({
      listed: (await names(running, SALES, '営業')).filter((name) => name.startsWith('x') || name.startsWith('入')),
      found: pathsOf(await ok<SearchBody>(running, SALES, search('insideword x', 100))).flat().filter((target) => target === '営業/x.txt' || target === '営業/入.txt'),
      text: (await send(running, SALES, document(id, 'text'))).status,
      versions: (await send(running, SALES, get(`/api/versions?${query({ path: '営業/x.txt' })}`))).status,
    });
    const history = async (): Promise<unknown> => (await ok<History>(running, SALES, get('/api/history?limit=1000'))).items;
    const before = await history();
    expect(await seen()).toEqual({ listed: ['x.txt'], found: ['営業/x.txt'], text: 200, versions: 200 });

    await ok(running, ALL, move('営業/x.txt', '経理/出.txt'));
    expect(await seen()).toEqual({ listed: [], found: [], text: 404, versions: 404 });
    // One end of the move is outside: the record would show the name
    expect(await history()).toEqual(before);
    await okTool(running, ALL, 'move_file', { from: '経理/出.txt', to: '営業/入.txt' });
    expect(await seen()).toEqual({ listed: ['入.txt'], found: ['営業/入.txt'], text: 200, versions: 404 });
    expect(await history()).toEqual(before);

    await ok(running, ALL, move('営業/入.txt', '経理/出.txt'));
    // The trash uses the path before the deletion, which is outside now
    const { id: item } = await ok<{ id: string }>(running, ALL, remove('経理/出.txt'));
    expect((await ok<TrashBody>(running, SALES, get('/api/trash'))).items.map((entry) => entry.id)).not.toContain(item);
    expect((await send(running, SALES, restore(item))).status).toBe(404);
    expect(await history()).toEqual(before);
  });
});

// ---------------------------------------------------------------- lists, counts and limits

describe('一覧・検索・ゴミ箱・履歴・監査の記録', () => {
  const HIDDEN_FIRST = 'あ機密'; // sorts before 営業 and 部門
  let rig: Rig;
  let running: Running;

  beforeAll(async () => {
    rig = new Rig();
    rig.put('営業/a.txt', 'insideword a');
    rig.put('営業/b.txt', 'insideword b');
    rig.put('営業/子/c.txt', 'insideword c');
    rig.put('営業部/a.txt', 'insideword hushword similar');
    rig.put('営業2機密/a.txt', 'insideword hushword similar too');
    rig.put('root機密.txt', 'insideword hushword root');
    for (const folder of ['部門', '部門/東', '部門/西機密', '部門/東/第一部機密']) rig.put(`${folder}/機密.txt`, `insideword hushword ${folder}`);
    // Folders whose names are the beginning of a folder that may be seen
    for (const folder of ['営', '部', '部門/東/第']) rig.put(`${folder}/機密.txt`, `insideword hushword ${folder}`);
    rig.put('部門/東/第一/ok.txt', 'insideword deep');

    // The same content inside and outside, with both notes. The hidden path sorts first
    rig.extracts('twin bytes', { status: 'unreadable', segments: [{ text: `twinword ${REMAINING}`, position: { kind: 'page-box', page: 3, box: [0, 0, 1, 1] } }], usedOcr: true, durationMs: 1 });
    for (const target of [`${HIDDEN_FIRST}/機密計画.pdf`, '営業/双子.pdf', '営業部/双子機密.pdf']) rig.put(target, 'twin bytes');

    // One file outside with far more and far better chunks than the files inside
    rig.put('経理/大量.txt', Array.from({ length: 300 }, (_, index) => `rankword rankword rankword n${index}`.padEnd(40, ' .')).join(''));
    for (const name of ['r1', 'r2', 'r3']) rig.put(`営業/${name}.txt`, `rankword ${name} ${'filler'.padEnd(20, 'x')}`);

    for (const reason of ['timeout', 'crashed'] as const) rig.extracts(`hush ${reason}`, { status: 'failed', reason, message: 'for the test', durationMs: 1 });
    rig.put(`${HIDDEN_FIRST}/f1.txt`, 'hush timeout');
    rig.put('経理/f2.txt', 'hush crashed');
    rig.put('営業/f3.txt', 'hush crashed');
    for (const target of ['営業/捨.txt', '経理/捨.txt', '営業部/捨.txt', '部門/東/捨機密.txt', '部門/東/第一/捨.txt']) rig.put(target, `insideword hushword deleted ${target}`);

    running = await rig.run({ FILETTO_SEARCH_UNPROCESSED_LIMIT: '1', FILETTO_CHUNK_CHARACTERS: '40', FILETTO_CHUNK_OVERLAP_CHARACTERS: '0' }, 20);
    for (const target of ['営業/捨.txt', '経理/捨.txt', '営業部/捨.txt', '部門/東/捨機密.txt', '部門/東/第一/捨.txt']) await ok(running, ALL, remove(target));

    // Files that stay in the queue
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    rig.onDispose(release);
    const waiting = [`${HIDDEN_FIRST}/p1.txt`, '経理/p2.txt', '営業/p3.txt'];
    for (const target of waiting) {
      rig.extracts(`hush waiting ${target}`, async () => {
        await gate;
        return { status: 'ok', segments: [], usedOcr: false, durationMs: 1 };
      });
      rig.put(target, `hush waiting ${target}`);
    }
    await vi.waitFor(async () => {
      expect((await ok<SearchBody>(running, ALL, search('insideword'))).pending).toBe(3);
      // The IDs are assigned after the files have been listed, in a later step of the scan
      for (const target of waiting) rig.idOf(target);
    }, WAIT);
  });

  afterAll(async () => {
    await rig.dispose();
  });

  it('F-003/AC-32 F-003/AC-55 一覧は範囲の中だけ。途中のフォルダは、範囲へ続くフォルダの名前だけを出す。スコープが複数なら足し合わせる', async () => {
    expect(await names(running, SALES, '')).toEqual(['営業']);
    expect((await names(running, SALES, '営業')).sort()).toEqual(['a.txt', 'b.txt', 'f3.txt', 'p3.txt', 'r1.txt', 'r2.txt', 'r3.txt', '双子.pdf', '子'].sort());
    expect(await names(running, SALES, '営業/子')).toEqual(['c.txt']);
    expect(await names(running, SALES, '営業\\子')).toEqual(['c.txt']);

    expect(await names(running, DEEP, '')).toEqual(['部門']);
    expect(await names(running, DEEP, '部門')).toEqual(['東']);
    expect(await names(running, DEEP, '部門/東')).toEqual(['第一']);
    expect(await names(running, DEEP, '部門/東/第一')).toEqual(['ok.txt']);

    for (const jwt of [scoped('sales', 'deep'), scoped('deep', 'no-such-scope', 'sales'), scoped('deep', 'overlapping', 'sales', 'sales')]) {
      expect(await names(running, jwt, '')).toEqual(['営業', '部門']);
      expect(await names(running, jwt, '部門')).toEqual(['東']);
    }
    expect((await names(running, ALL, '')).length).toBeGreaterThan(5);
    expect(await names(running, SALES_AND_ALL, '営業部')).toEqual(['a.txt', '双子機密.pdf']);
  });

  it('F-003/AC-55 途中のフォルダの更新時刻は出さない。範囲の中のものの更新時刻は出す', async () => {
    const times = async (jwt: string, folder: string): Promise<Record<string, string>> =>
      Object.fromEntries((await ok<Listing>(running, jwt, files(folder))).entries.map((entry) => [entry.name, entry.modifiedAt]));
    const hidden = '1970-01-01T00:00:00.000Z';
    expect(await times(DEEP, '')).toEqual({ 部門: hidden });
    expect(await times(DEEP, '部門')).toEqual({ 東: hidden });
    expect(await times(DEEP, '部門/東/第一')).toEqual({ 'ok.txt': OLD.toISOString() });
    const all = await times(ALL, '');
    expect(all['部門']).not.toBe(hidden);
    expect(await times(scoped('sales', 'deep'), '')).toEqual({ 営業: all['営業'], 部門: hidden });
  });

  it('F-003/AC-55 候補の点は、範囲で除いた後のものだけでそろえる(先頭は 1。外に、より合う文書が在ることが分からない)', async () => {
    for (const jwt of [ALL, SALES]) {
      for (const word of ['rankword', 'insideword', 'twinword']) {
        const scores = (await ok<SearchBody>(running, jwt, search(word, 100))).hits.map((hit) => hit.score);
        expect(scores[0], word).toBe(1);
        expect(scores).toEqual([...scores].sort((a, b) => b - a));
        expect((await okTool<SearchBody>(running, jwt, 'search_documents', { query: word, limit: 100 })).hits.map((hit) => hit.score)).toEqual(scores);
      }
    }
  });

  it('F-003/AC-25 F-003/AC-56 途中のフォルダは名前が見えるだけで、その中の範囲の外のものは指せず、そこへ移せない', async () => {
    const missing = await send(running, DEEP, files('部門/東/第一/無い'));
    expect(missing.status).toBe(404);
    for (const target of ['部門/西機密', '部門/機密.txt', '部門/東/第一部機密', '部門/東/機密.txt', '営業']) expect(await send(running, DEEP, files(target)), target).toEqual(missing);
    const disk = rig.disk();
    const removal = await send(running, DEEP, remove('部門/東/第一/無い.txt'));
    for (const target of ['部門/機密.txt', '部門/東/機密.txt', '部門/西機密']) expect(await send(running, DEEP, remove(target)), target).toEqual(removal);
    for (const target of ['部門/新.txt', '部門/東/新.txt', '部門/東/第一部機密/新.txt', '部門/東/機密.txt', '部門/北/新.txt']) {
      expect((await send(running, DEEP, move('部門/東/第一/ok.txt', target))).status, target).toBe(404);
    }
    expect(rig.disk()).toEqual(disk);
  });

  it('F-003/AC-55 検索は、範囲の中のファイルだけを候補に出す(REST と MCP で同じ)', async () => {
    const inside = ['営業/a.txt', '営業/b.txt', '営業/子/c.txt'];
    for (const jwt of [SALES, scoped('overlapping'), scoped('overlapping', 'sales')]) {
      const body = await ok<SearchBody>(running, jwt, search('insideword', 100));
      expect(pathsOf(body).flat().sort()).toEqual(inside);
      expect(await okTool(running, jwt, 'search_documents', { query: 'insideword', limit: 100 })).toEqual(body);
    }
    expect(pathsOf(await ok<SearchBody>(running, DEEP, search('insideword', 100)))).toEqual([['部門/東/第一/ok.txt']]);
    expect(pathsOf(await ok<SearchBody>(running, ALL, search('insideword', 100))).length).toBeGreaterThan(8);
    // A word that is only outside: no candidate, as for a word that is nowhere
    const nowhere = await ok(running, SALES, search('nowhereword'));
    expect(nowhere).toMatchObject({ hits: [] });
    expect(await ok(running, SALES, search('hushword'))).toEqual(nowhere);
  });

  it('F-003/AC-55 F-003/AC-58 同じ内容が範囲の中と外に在るとき、外のファイルの名前は、files にも付記の文言にも出ず、記録もしない', async () => {
    expect(pathsOf(await ok<SearchBody>(running, ALL, search('twinword')))).toEqual([[`${HIDDEN_FIRST}/機密計画.pdf`, '営業/双子.pdf', '営業部/双子機密.pdf']]);
    const before = rig.sql('SELECT seq FROM document_uses').length;

    const body = await ok<SearchBody>(running, SALES, search('twinword'));
    expect(body.hits).toHaveLength(1);
    expect(body.hits[0]?.files).toEqual([{ id: rig.idOf('営業/双子.pdf'), name: '双子.pdf', path: '営業/双子.pdf' }]);
    expect(body.hits[0]?.notes.map((note) => note.code).sort()).toEqual(['glyph-remaining', 'unreadable']);
    for (const note of body.hits[0]?.notes ?? []) expect(note.message).toContain('双子.pdf');
    expect(await okTool(running, SALES, 'search_documents', { query: 'twinword' })).toEqual(body);

    const uses = rig.sql<{ kind: string; via: string; file_key: string }>('SELECT kind, via, file_key FROM document_uses ORDER BY seq').slice(before);
    expect(uses).toEqual(['rest', 'mcp'].map((via) => ({ kind: 'search', via, file_key: rig.idOf('営業/双子.pdf') })));
  });

  it('F-003/AC-41 F-003/AC-55 limit は、範囲で除いた後の件数に掛かる(範囲の外に、点の高い候補が 100 件より多く在っても)', async () => {
    const top = await ok<SearchBody>(running, ALL, search('rankword', 100));
    expect(pathsOf(top)).toEqual(Array.from({ length: 100 }, () => ['経理/大量.txt']));

    const inside = ['営業/r1.txt', '営業/r2.txt', '営業/r3.txt'];
    for (const [limit, count] of [[1, 1], [2, 2], [3, 3], [undefined, 3], [100, 3]] as const) {
      const found = pathsOf(await ok<SearchBody>(running, SALES, search('rankword', limit))).flat();
      expect(found, `limit ${limit}`).toHaveLength(count);
      expect(inside).toEqual(expect.arrayContaining(found));
      expect(new Set(found).size).toBe(count);
    }
    expect((await okTool<SearchBody>(running, SALES, 'search_documents', { query: 'rankword', limit: 3 })).hits).toHaveLength(3);
  });

  it('F-003/AC-10 F-003/AC-55 pending・failed の件数と未処理の一覧は、範囲の中だけを数える(一覧の上限は、除いた後に掛かる)', async () => {
    expect(await ok(running, ALL, search('insideword'))).toMatchObject({ pending: 3, failed: 3, unprocessed: [{ path: `${HIDDEN_FIRST}/f1.txt` }] });
    const expected = { pending: 1, failed: 1, unprocessed: [{ path: '営業/f3.txt', reason: 'crashed' }] };
    expect(await ok(running, SALES, search('insideword'))).toMatchObject(expected);
    expect(await okTool(running, SALES, 'search_documents', { query: 'insideword' })).toMatchObject(expected);
    expect(await ok(running, DEEP, search('insideword'))).toMatchObject({ pending: 0, failed: 0, unprocessed: [] });

    // The waiting file outside is as absent as any other
    expect(await send(running, SALES, document(rig.idOf('経理/p2.txt'), 'text'))).toEqual(await send(running, SALES, document('no-such-id', 'text')));
    expect((await send(running, SALES, document(rig.idOf('営業/p3.txt'), 'text'))).status).toBe(409);
  });

  it('F-003/AC-26 F-003/AC-55 ゴミ箱の一覧は、削除前のパスが範囲の中のものだけ(REST と MCP で同じ)', async () => {
    const originals = (body: TrashBody): string[] => body.items.map((item) => item.originalPath);
    expect(originals(await ok(running, ALL, get('/api/trash')))).toHaveLength(5);
    for (const [jwt, expected] of [[SALES, ['営業/捨.txt']], [DEEP, ['部門/東/第一/捨.txt']], [scoped('sales', 'deep'), ['営業/捨.txt', '部門/東/第一/捨.txt']]] as const) {
      const body = await ok<TrashBody>(running, jwt, get('/api/trash'));
      expect(originals(body)).toEqual(expected);
      expect(await okTool(running, jwt, 'list_trash', {})).toEqual(body);
    }
  });

  it('F-003/AC-55 履歴は、動かす前と後の両方が範囲の中の記録だけ。limit は、除いた後の件数に掛かる', async () => {
    const record = (kind: string, before: string, after: string | null): void =>
      void rig.sql('INSERT INTO operations(at, kind, path_before, path_after, via) VALUES(?, ?, ?, ?, ?)', NOW.toISOString(), kind, before, after, 'rest');
    record('rename', '営業/h1.txt', '営業/h2.txt');
    record('move', '営業/h2.txt', '営業/子/h2.txt');
    record('restore', '営業/h3.txt', '営業/h3.txt');
    record('move', '営業/h4.txt', '経理/h4.txt');
    record('move', '経理/h5.txt', '営業/h5.txt');
    record('rename', '営業部/h6.txt', '営業部/h7.txt');
    record('delete', '営業部/h8.txt', null);
    rig.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
       INSERT INTO operations(at, kind, path_before, path_after, via) SELECT ?, 'rename', '経理/' || i, '経理/z' || i, 'rest' FROM n`,
      NOW.toISOString(),
    );
    const expected = ['営業/h3.txt', '営業/h2.txt', '営業/h1.txt', '営業/捨.txt'];
    const before = async (jwt: string, suffix: string): Promise<string[]> => (await ok<History>(running, jwt, get(`/api/history${suffix}`))).items.map((item) => item.pathBefore);
    expect(await before(SALES, '')).toEqual(expected);
    expect(await before(SALES, '?limit=1000')).toEqual(expected);
    expect(await before(SALES, '?limit=2')).toEqual(expected.slice(0, 2));
    expect(await before(DEEP, '?limit=1')).toEqual(['部門/東/第一/捨.txt']);
    expect(await before(ALL, '')).toHaveLength(100);
  });

  it('F-003/AC-32 範囲が空のとき(スコープが無い・形が違う・ポリシーに無い名前)は、401 ではなく、200 で何も出ない', async () => {
    const claim = (value: unknown): string => token({ [CLAIMS]: value });
    const empty: Record<string, string> = {
      'no claim': token(undefined),
      'claim null': claim(null),
      'claim as a string': claim('everything'),
      'claim as an array': claim(['everything']),
      'no scope': claim({ sub_kind: 'admin' }),
      'empty scope': scoped(),
      'scope as a string': claim({ scope: 'everything' }),
      'scopes in one string': scoped('everything sales'),
      'scope as an object': claim({ scope: { 0: 'everything', length: 1 } }),
      'scope null': claim({ scope: null }),
      'scope nested': claim({ scope: [['everything']] }),
      'a value that is not a string': claim({ scope: ['everything', 1] }),
      'scope at the top': token({ scope: ['everything'], scp: ['everything'], sales: ['everything'] }),
      'claims under another name': token({ claims: { scope: ['everything'] }, 'https://filetto.example/claims/': { scope: ['everything'] } }),
      'unknown name': scoped('no-such-scope'),
      'another case, spaces': scoped('Everything', 'EVERYTHING', ' everything', 'everything ', ''),
      'a folder instead of a name': scoped('営業', '/', '*', '.'),
      'a scope without folders': scoped('nothing'),
      'names that every object has': scoped('constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'),
    };
    const id = rig.idOf('営業/a.txt');
    for (const [label, jwt] of Object.entries(empty)) {
      expect(await ok(running, jwt, get('/api/files')), label).toEqual({ path: '', entries: [] });
      expect(await ok(running, jwt, search('insideword', 100)), label).toMatchObject({ pending: 0, failed: 0, unprocessed: [], hits: [] });
      expect(await okTool(running, jwt, 'search_documents', { query: 'twinword' }), label).toMatchObject({ pending: 0, failed: 0, unprocessed: [], hits: [] });
      expect(await ok(running, jwt, get('/api/trash')), label).toMatchObject({ items: [] });
      expect(await okTool(running, jwt, 'list_trash', {}), label).toMatchObject({ items: [] });
      expect(await ok(running, jwt, get('/api/history')), label).toEqual({ items: [] });
      expect(await send(running, jwt, files('営業')), label).toEqual(await send(running, jwt, files('無い')));
      expect(await send(running, jwt, document(id, 'text')), label).toEqual(await send(running, jwt, document('no-such-id', 'text')));
      expect((await send(running, jwt, remove('営業/a.txt'))).status, label).toBe(404);
    }
    expect(fs.existsSync(path.join(rig.sourceDir, '営業/a.txt'))).toBe(true);
  });

  it('F-003/AC-32 範囲の違う要求が同時に来ても、それぞれの範囲で答える', async () => {
    const expected = new Map([
      [SALES, ['営業']],
      [DEEP, ['部門']],
      [scoped('nothing'), []],
      [scoped('sales', 'deep'), ['営業', '部門']],
    ]);
    const all = await names(running, ALL, '');
    const jobs = Array.from({ length: 10 }, () => [...expected, [ALL, all] as const]).flat();
    await Promise.all(
      jobs.map(async ([jwt, roots]) => {
        const [listed, found, tooled] = await Promise.all([names(running, jwt, ''), ok<SearchBody>(running, jwt, search('insideword', 100)), okTool<SearchBody>(running, jwt, 'search_documents', { query: 'insideword', limit: 100 })]);
        expect(listed).toEqual(roots);
        expect(tooled).toEqual(found);
        const tops = new Set(pathsOf(found).flat().map((target) => target.split('/')[0]));
        expect([...tops].sort()).toEqual(roots === all ? expect.arrayContaining(['営業', '営業部', '部門']) : roots);
      }),
    );
  });

  it('F-003/AC-34 監査の記録は、JWT を求める要求 1 回につき 1 行。経路は値を含まない形で、JWT・sub・パス・検索語を残さない', async () => {
    const request = async (call: Call, headers: Record<string, string> = {}): Promise<number> => {
      const response = await running.handle(new Request(`http://localhost${call.target}`, { method: call.method, headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }) }));
      await response.arrayBuffer();
      return response.status;
    };
    const signed = { authorization: `Bearer ${SALES}` };
    const batch = [tool('list_trash', {}).body, tool('read_document', { id: rig.idOf('経理/大量.txt') }).body].map((message, index) => ({ ...(message as Json), id: index + 1 }));
    const cases: [Call, Record<string, string>, number, [via: string, route: string, decision: string] | undefined][] = [
      [get('/api/health'), {}, 200, undefined],
      [get('/api/health'), signed, 200, undefined],
      [get('/api/openapi.json'), signed, 200, undefined],
      [get('/api/files'), {}, 401, ['rest', 'GET /api/files', 'unauthorized']],
      [remove('経理/大量.txt'), { authorization: 'Bearer broken-token' }, 401, ['rest', 'DELETE /api/files', 'unauthorized']],
      [document('some-secret-id', 'text'), {}, 401, ['rest', 'GET /api/documents/{id}/text', 'unauthorized']],
      [tool('list_trash', {}), {}, 401, ['mcp', 'POST /mcp', 'unauthorized']],
      [get('/api/秘密の経路/123?q=askedword'), {}, 401, ['rest', 'unknown', 'unauthorized']],
      [get('/api/秘密の経路/123?q=askedword'), signed, 404, ['rest', 'unknown', 'allowed']],
      [search('askedword'), signed, 200, ['rest', 'GET /api/search', 'allowed']],
      // Left out of the lists, but not asked for
      [files(''), signed, 200, ['rest', 'GET /api/files', 'allowed']],
      [search('twinword'), signed, 200, ['rest', 'GET /api/search', 'allowed']],
      [get('/api/trash'), signed, 200, ['rest', 'GET /api/trash', 'allowed']],
      [get('/api/history'), signed, 200, ['rest', 'GET /api/history', 'allowed']],
      [search(' '), signed, 400, ['rest', 'GET /api/search', 'allowed']],
      [tool('search_documents', { query: 'askedword' }), signed, 200, ['mcp', 'POST /mcp', 'allowed']],
      // Two calls in one request: one row, and one of the two asks for something outside
      [{ method: 'POST', target: '/mcp', body: batch }, signed, 200, ['mcp', 'POST /mcp', 'out-of-scope']],
    ];
    const before = rig.audit().length;
    for (const [call, headers, status] of cases) expect(await request(call, headers), `${call.method} ${call.target}`).toBe(status);
    const added = rig.audit().slice(before);
    expect(added.map(({ via, route, decision }) => [via, route, decision])).toEqual(cases.flatMap(([, , , row]) => (row === undefined ? [] : [row])));

    const columns = rig.sql<{ name: string }>('SELECT name FROM pragma_table_info(?)', 'access_audit').map((column) => column.name);
    expect(columns).toEqual(['seq', 'at', 'via', 'route', 'policy_version', 'decision']);
    const rows = rig.audit();
    expect(new Set(rows.map((row) => row.policy_version))).toEqual(new Set([POLICY_VERSION]));
    expect(new Set(rows.map((row) => row.at))).toEqual(new Set([NOW.toISOString()]));
    const written = JSON.stringify(rows);
    for (const needle of [SUB, 'Bearer', 'broken-token', 'eyJ', 'askedword', 'twinword', '秘密', '営業', '経理', 'some-secret-id', 'sales', 'everything', rig.idOf('経理/大量.txt')]) expect(written.includes(needle), needle).toBe(false);
    const logged = rig.stderr.join('');
    for (const needle of [SUB, 'broken-token', 'eyJ', 'askedword']) expect(logged.includes(needle), needle).toBe(false);
  });

  it('F-003/AC-34 監査を記録できなくても、応答は変わらず、標準エラー出力へ 1 行出す', async () => {
    const calls: [Call, string | undefined][] = [
      [files('営業'), SALES],
      [files('経理'), SALES],
      [tool('list_trash', {}), SALES],
      [files('営業'), undefined],
    ];
    const run = async ([call, jwt]: [Call, string | undefined]): Promise<Answer> => {
      if (jwt !== undefined) return await send(running, jwt, call);
      const response = await running.handle(new Request(`http://localhost${call.target}`));
      return { status: response.status, text: await response.text() };
    };
    const expected: Answer[] = [];
    for (const call of calls) expected.push(await run(call));
    const rows = rig.audit().length;
    rig.sql("CREATE TRIGGER no_audit BEFORE INSERT ON access_audit BEGIN SELECT RAISE(ABORT, 'refused by the test'); END");
    try {
      for (const [index, call] of calls.entries()) {
        const lines = rig.stderr.length;
        expect(await run(call)).toEqual(expected[index]);
        const added = rig.stderr.slice(lines).join('');
        expect(added.split('\n').filter((line) => line !== ''), added).toHaveLength(1);
        expect(added).not.toMatch(/eyJ|subject-1d7e40/);
      }
      expect(rig.audit()).toHaveLength(rows);
    } finally {
      rig.sql('DROP TRIGGER no_audit');
    }
  });
});

// ---------------------------------------------------------------- links

describe('原本ディレクトリの中のリンク', () => {
  const LINKED = /近道|内側|外側/;
  /** Paths through a link: to a folder outside the scope, to a folder inside it, to a folder outside the source */
  const THROUGH = ['営業/近道/x.txt', '営業/内側/c.txt', '近道/x.txt'];
  const TOKENS = [
    ['sales', SALES],
    ['everything', ALL],
  ] as const;
  let rig: Rig;
  let running: Running;
  const ids = new Map<string, string>();
  let trashed: string;
  let off: { root: string[]; listed: string[]; through: string[]; found: string[]; text: Json; versions: number; moved: boolean };

  beforeAll(async () => {
    rig = new Rig();
    rig.put('営業/x.txt', 'insideword x');
    rig.put('営業/m.txt', 'insideword m');
    rig.put('営業/子/c.txt', 'insideword c');
    rig.put('営業/後/r.txt', 'insideword r');
    rig.put('経理/x.txt', 'hushword x');
    rig.put('経理/奥/y.txt', 'hushword y');
    rig.extracts('hush failed', { status: 'failed', reason: 'timeout', message: 'for the test', durationMs: 1 });
    rig.put('経理/失敗.txt', 'hush failed');
    const beyond = path.join(rig.root, 'beyond');
    fs.mkdirSync(beyond);
    fs.writeFileSync(path.join(beyond, 'z.txt'), 'hushword z');
    rig.link('営業/近道', '経理');
    rig.link('営業/内側', '営業/子');
    rig.link('営業/外側', beyond);
    rig.link('近道', '経理');

    // Without the authorization first: the links are followed, and their files get IDs, versions and derived data
    const before = await rig.run({ FILETTO_AUTH: 'off' });
    for (const target of THROUGH) ids.set(target, rig.idOf(target));
    const at = (target: string): Call => get(`/api/versions?${query({ path: target })}`);
    off = {
      root: await names(before, ALL, ''),
      listed: await names(before, ALL, '営業'),
      through: await names(before, ALL, '営業/近道'),
      found: pathsOf(await ok<SearchBody>(before, ALL, search('hushword x'))).flat(),
      text: await ok(before, ALL, document(ids.get('営業/近道/x.txt') ?? '', 'text')),
      versions: (await send(before, ALL, at('営業/近道/x.txt'))).status,
      moved: (await send(before, ALL, move('営業/m.txt', '営業/近道/m.txt'))).status === 200 && fs.existsSync(path.join(rig.sourceDir, '経理/m.txt')),
    };
    trashed = (await ok<{ id: string }>(before, ALL, remove('営業/後/r.txt'))).id;
    await before.close();
    // The folder of the deleted file is now a link to a folder outside the scope
    fs.rmdirSync(path.join(rig.sourceDir, '営業/後'));
    rig.link('営業/後', '経理');
  });

  afterAll(async () => {
    await rig.dispose();
  });

  it('F-003/AC-29 認可を適用しない間は、いままでどおりリンクをたどる', () => {
    expect(off.root).toEqual(['営業', '経理', '近道'].sort());
    expect(off.listed).toEqual(['m.txt', 'x.txt', '内側', '子', '後', '近道'].sort());
    expect(off.through).toEqual(['x.txt', '失敗.txt', '奥'].sort());
    expect(off.found).toEqual(expect.arrayContaining(['営業/近道/x.txt', '経理/x.txt', '近道/x.txt']));
    expect(off.text).toMatchObject({ path: '営業/近道/x.txt', text: 'hushword x' });
    expect(off.versions).toBe(200);
    expect(off.moved).toBe(true);
  });

  it('F-003/AC-55 認可を適用して起動した直後、最初の走査が終わる前でも、前の起動でリンクをたどって取り込んだものは出ない', async () => {
    let release!: () => void;
    rig.hold = new Promise<void>((resolve) => (release = resolve));
    try {
      const early = await rig.run();
      try {
        for (const [label, jwt] of TOKENS) {
          const body = await ok<SearchBody>(early, jwt, search('hushword x', 100));
          expect(pathsOf(body).flat().filter((target) => LINKED.test(target)), label).toEqual([]);
          const missing = await send(early, jwt, document('no-such-id', 'text'));
          for (const target of THROUGH) expect(await send(early, jwt, document(ids.get(target) ?? '', 'text')), `${label} ${target}`).toEqual(missing);
        }
      } finally {
        release();
        await early.close();
      }
    } finally {
      release();
      rig.hold = undefined;
    }
  });

  describe('認可を適用している間', () => {
    beforeAll(async () => {
      running = await rig.run();
    });

    it('F-003/AC-25 F-003/AC-55 一覧に出ず、指しても無いときと同じ(範囲が全体の JWT でも)', async () => {
      expect(await names(running, ALL, '')).toEqual(['営業', '経理']);
      for (const [label, jwt] of TOKENS) {
        expect(await names(running, jwt, '営業'), label).toEqual(['x.txt', '子']);
        const missing = await send(running, jwt, files('営業/無い'));
        expect(missing.status).toBe(404);
        for (const target of ['営業/近道', '営業/近道/奥', '営業\\近道\\奥', '営業/近道/x.txt', '営業/内側', '営業/外側', '営業/外側/z.txt', '営業/後', '近道']) expect(await send(running, jwt, files(target)), `${label} ${target}`).toEqual(missing);
      }
      // A policy that names a link shows nothing of what is behind it
      const linked = scoped('linked');
      expect(await names(running, linked, '営業')).toEqual([]);
      expect((await send(running, linked, files('営業/近道'))).status).toBe(404);
      expect(await ok(running, linked, search('hushword'))).toMatchObject({ hits: [], failed: 0, pending: 0, unprocessed: [] });
    });

    it('F-003/AC-55 検索の候補・未処理の一覧・件数に出ない', async () => {
      const all = await ok<SearchBody>(running, ALL, search('hushword', 100));
      expect(pathsOf(all).flat().sort()).toEqual(['経理/x.txt', '経理/奥/y.txt']);
      expect(all).toMatchObject({ pending: 0, failed: 1, unprocessed: [{ path: '経理/失敗.txt' }] });
      expect(await okTool(running, ALL, 'search_documents', { query: 'hushword', limit: 100 })).toEqual(all);
      expect(await ok(running, SALES, search('hushword', 100))).toMatchObject({ hits: [], pending: 0, failed: 0, unprocessed: [] });
      for (const [label, jwt] of TOKENS) {
        const found = pathsOf(await ok<SearchBody>(running, jwt, search('insideword', 100))).flat();
        expect(found.filter((target) => LINKED.test(target)), label).toEqual([]);
        expect(found, label).toEqual(expect.arrayContaining(['営業/x.txt', '営業/子/c.txt']));
      }
    });

    it('F-003/AC-25 前に割り当てた安定 ID で指しても、本文・原本・表示の記録は、無いときと同じ', async () => {
      const calls: [string, (id: string) => Call][] = [...['text', 'content', 'views'].map((rest): [string, (id: string) => Call] => [rest, (id) => document(id, rest)]), ['read_document', (id) => tool('read_document', { id })]];
      for (const [label, jwt] of TOKENS) {
        for (const [name, call] of calls) {
          const missing = await send(running, jwt, call('no-such-id'));
          for (const target of THROUGH) expect(await send(running, jwt, call(ids.get(target) ?? '')), `${label} ${name} ${target}`).toEqual(missing);
        }
      }
    });

    it('F-003/AC-25 リンクを通るパスのバージョン(前に保管したもの)も、無いときと同じ', async () => {
      for (const [label, jwt] of TOKENS) {
        for (const call of [(target: string) => get(`/api/versions?${query({ path: target })}`), (target: string) => get(`/api/versions/v1?${query({ path: target })}`)]) {
          const missing = await send(running, jwt, call('営業/無い.txt'));
          for (const target of THROUGH) expect(await send(running, jwt, call(target)), `${label} ${target}`).toEqual(missing);
        }
      }
    });

    it('F-003/AC-25 F-003/AC-56 リンクを通るパスは、削除も移動の元にも先にもできず、何も動かない(REST と MCP)', async () => {
      const disk = rig.disk();
      const ways = [
        { by: 'rest', moving: move, removing: remove },
        { by: 'mcp', moving: (from: string, to: string) => tool('move_file', { from, to }), removing: (target: string) => tool('delete_file', { path: target }) },
      ];
      for (const [label, jwt] of TOKENS) {
        for (const { by, moving, removing } of ways) {
          const noFile = await send(running, jwt, removing('営業/無い.txt'));
          const noMove = await send(running, jwt, moving('営業/無い.txt', '営業/新.txt'));
          for (const target of [...THROUGH, '営業/近道', '営業/外側/z.txt']) {
            expect(await send(running, jwt, removing(target)), `${label} ${by} delete ${target}`).toEqual(noFile);
            expect(await send(running, jwt, moving(target, '営業/新.txt')), `${label} ${by} from ${target}`).toEqual(noMove);
          }
          // A new file, an existing file, a folder that would be made, a link inside the scope, a link out of the source
          for (const target of ['営業/近道/新.txt', '営業/近道/x.txt', '営業/近道/新しい/深い/新.txt', '営業/内側/新.txt', '営業/外側/新.txt', '近道/新.txt', '営業\\近道\\新.txt']) {
            expect(await send(running, jwt, moving('営業/x.txt', target)), `${label} ${by} to ${target}`).toEqual(noMove);
          }
        }
      }
      expect(rig.disk()).toEqual(disk);
      expect(fs.readdirSync(path.join(rig.root, 'beyond'))).toEqual(['z.txt']);
    });

    it('F-003/AC-25 F-003/AC-26 復元の先が、削除の後にリンクになっていたら、復元できず、無いときと同じで、何も動かない(REST と MCP)', async () => {
      const disk = rig.disk();
      for (const [label, jwt] of TOKENS) {
        for (const call of [restore, (id: string) => tool('restore_file', { id })]) {
          expect(await send(running, jwt, call(trashed)), label).toEqual(await send(running, jwt, call('no-such-item')));
        }
      }
      expect(rig.disk()).toEqual(disk);
      expect(fs.existsSync(path.join(rig.sourceDir, '経理/r.txt'))).toBe(false);
      // With a real folder in its place, the same item can be restored
      fs.unlinkSync(path.join(rig.sourceDir, '営業/後'));
      await ok(running, SALES, restore(trashed));
      expect(fs.readFileSync(path.join(rig.sourceDir, '営業/後/r.txt'), 'utf8')).toBe('insideword r');
    });
  });
});

describe('認可を適用しないとき', () => {
  it('F-003/AC-29 F-003/AC-34 監査の記録は 1 行も足さず、JWT の範囲でも絞らない', async () => {
    const rig = new Rig();
    try {
      rig.put('経理/a.txt', 'hushword');
      const running = await rig.run({ FILETTO_AUTH: 'off' });
      for (const headers of [{}, { authorization: `Bearer ${SALES}` }]) {
        const response = await running.handle(new Request('http://localhost/api/files', { headers }));
        expect(await response.json()).toMatchObject({ entries: [{ name: '経理' }] });
      }
      const tables = rig.sql("SELECT name FROM sqlite_master WHERE name = 'access_audit'");
      if (tables.length > 0) expect(rig.audit()).toEqual([]);
    } finally {
      await rig.dispose();
    }
  });
});
