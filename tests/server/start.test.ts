import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCP_TOOL_NAMES } from '../../src/mcp/index.js';
import { start } from '../../src/server/index.js';
import type { Running, StartOptions, StartResult } from '../../src/server/index.js';

// Every test opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SOURCE = 'FILETTO_SOURCE_PATH';
const LORE = 'FILETTO_LORE_PATH';
const TRASH = 'FILETTO_TRASH_PATH';
const DERIVED = 'FILETTO_DERIVED_PATH';
const RETENTION_DAYS = 'FILETTO_TRASH_RETENTION_DAYS';
const SWEEP_INTERVAL = 'FILETTO_TRASH_SWEEP_INTERVAL_MINUTES';
const VERIFY_INTERVAL = 'FILETTO_VERIFY_INTERVAL_MINUTES';
const PORT = 'FILETTO_PORT';
const BASE_PATH = 'FILETTO_BASE_PATH';
const ALLOWED_ORIGINS = 'FILETTO_ALLOWED_ORIGINS';
/** Values of the ingestion (F-002) for the temporary defaults file */
const INGESTION_DEFAULTS = {
  FILETTO_CHUNK_CHARACTERS: '400',
  FILETTO_CHUNK_OVERLAP_CHARACTERS: '100',
  FILETTO_EXTRACT_CONCURRENCY: '1',
  FILETTO_EXTRACT_TIMEOUT_SECONDS: '300',
  FILETTO_SCAN_INTERVAL_SECONDS: '60',
  FILETTO_SEARCH_WEIGHTS: '3:7',
};

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const T0 = Date.parse('2026-01-02T03:04:05.678Z');
const A_CONTENT = 'content of docs/a.txt \u2014 zzq-15\n';
const B_CONTENT = 'content of docs/b.txt\n';
const WAIT_LIMIT_MS = 30_000;
const WAIT_STEP_MS = 10;

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

interface RecordingStderr {
  write(text: string): unknown;
  readonly chunks: string[];
  text(): string;
}

function recordingStderr(): RecordingStderr {
  const chunks: string[] = [];
  return {
    chunks,
    write(text: string): unknown {
      chunks.push(text);
      return true;
    },
    text: () => chunks.join(''),
  };
}

interface FakeTimers {
  readonly timers: {
    setInterval(handler: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
  };
  readonly registered: Array<{ handler: () => void; ms: number; handle: object }>;
  readonly cleared: unknown[];
}

/** Records the registrations; never fires by itself. Each registration gets its own handle. */
function fakeTimers(): FakeTimers {
  const registered: Array<{ handler: () => void; ms: number; handle: object }> = [];
  const cleared: unknown[] = [];
  return {
    registered,
    cleared,
    timers: {
      setInterval(handler: () => void, ms: number): unknown {
        const handle = { name: `fake-interval-handle-${registered.length}` };
        registered.push({ handler, ms, handle });
        return handle;
      },
      clearInterval(target: unknown): void {
        cleared.push(target);
      },
    },
  };
}

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Every directory and file below `root` (relative path, '/' separated) with the hash of each file. */
function snapshot(root: string): string[] {
  const lines: string[] = [];
  function walk(directory: string, prefix: string): void {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
      const absolute = path.join(directory, dirent.name);
      if (dirent.isDirectory()) {
        lines.push(`dir  ${relative}`);
        walk(absolute, relative);
      } else {
        lines.push(`file ${relative} ${sha256(fs.readFileSync(absolute))}`);
      }
    }
  }
  walk(root, '');
  return lines.sort();
}

/** The hash of every file below `root`. */
function hashesUnder(root: string): string[] {
  return snapshot(root)
    .filter((line) => line.startsWith('file '))
    .map((line) => line.slice(line.lastIndexOf(' ') + 1))
    .sort();
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Checks the condition at a short interval until it holds; fails after the limit. */
async function waitFor(what: string, condition: () => boolean | Promise<boolean>, limitMs = WAIT_LIMIT_MS): Promise<void> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) throw new Error(`timed out while waiting for: ${what}`);
    await sleep(WAIT_STEP_MS);
  }
}

function filesUrl(relativePath: string): string {
  return `/api/files?path=${encodeURIComponent(relativePath)}`;
}

interface SendOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** Hands a request to the running app without a port. The Host comes from the URL. */
async function send(running: Running, target: string, options: SendOptions = {}): Promise<Response> {
  const init: RequestInit = { method: options.method ?? 'GET', headers: { ...(options.headers ?? {}) } };
  if (options.body !== undefined) init.body = options.body;
  return await running.handle(new Request(`http://localhost${target}`, init));
}

async function sendMove(running: Running, from: string, to: string): Promise<Response> {
  return await send(running, '/api/files/move', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ from, to }),
  });
}

/** POST of one JSON-RPC 2.0 request to the MCP endpoint (same headers as tests/mcp/http.test.ts). */
async function rpc(running: Running, method: string, params: Json): Promise<Response> {
  return await send(running, '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

/** The response must be a 200 JSON-RPC response with a `result`; returns the `result`. */
async function rpcResult(response: Response): Promise<Json> {
  expect(response.status).toBe(200);
  const body: unknown = JSON.parse(await response.text());
  expect(isObject(body)).toBe(true);
  expect(isObject((body as Json)['result'])).toBe(true);
  return (body as Json)['result'] as Json;
}

function toolNames(result: Json): string[] {
  expect(Array.isArray(result['tools'])).toBe(true);
  return (result['tools'] as Json[]).map((tool) => tool['name'] as string);
}

async function expectErrorCode(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  const body = JSON.parse(await response.text()) as { error?: { code?: unknown } };
  expect(body.error?.code).toBe(code);
}

async function trashBody(running: Running): Promise<Json> {
  const response = await send(running, '/api/trash');
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  expect(isObject(body)).toBe(true);
  expect(Array.isArray((body as Json)['items'])).toBe(true);
  return body as Json;
}

async function trashPaths(running: Running): Promise<unknown[]> {
  return ((await trashBody(running))['items'] as Json[]).map((item) => item['originalPath']);
}

async function historyItems(running: Running): Promise<Json[]> {
  const response = await send(running, '/api/history');
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  expect(isObject(body)).toBe(true);
  expect(Array.isArray((body as Json)['items'])).toBe(true);
  return (body as Json)['items'] as Json[];
}

/** Deletes a file through the REST API and returns the `id` of the trash item. */
async function deleteFile(running: Running, relativePath: string): Promise<string> {
  const response = await send(running, filesUrl(relativePath), { method: 'DELETE' });
  expect(response.status).toBe(200);
  const body = (await response.json()) as Json;
  expect(typeof body['id']).toBe('string');
  return body['id'] as string;
}

/** A port nobody listens on at the moment. */
async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('no port'));
        return;
      }
      server.close(() => {
        resolve(address.port);
      });
    });
  });
}

async function canConnect(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

interface LineCollector {
  /** complete, non-empty lines so far */
  readonly lines: string[];
  /** everything received so far */
  raw(): string;
  /** what has arrived after the last newline */
  rest(): string;
}

function collectLines(stream: PassThrough): LineCollector {
  const lines: string[] = [];
  let all = '';
  let buffer = '';
  stream.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    all += text;
    buffer += text;
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line !== '') lines.push(line);
    }
  });
  return { lines, raw: () => all, rest: () => buffer };
}

function parsedOrUndefined(line: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

describe('起動の入口(start)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let loreDir: string;
  let trashDir: string;
  let defaultsPath: string;
  let runnings: Running[];

  interface Boot {
    readonly result: StartResult;
    readonly stderr: RecordingStderr;
    readonly fake: FakeTimers;
  }

  interface Booted {
    readonly running: Running;
    readonly stderr: RecordingStderr;
    readonly fake: FakeTimers;
  }

  function baseEnv(extra: Env = {}): Env {
    return { [SOURCE]: sourceDir, [LORE]: loreDir, [TRASH]: trashDir, [DERIVED]: path.join(tempRoot, 'derived'), ...extra };
  }

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  /** start() with listen: false, recorded timers and the temporary defaults file, unless overridden. */
  async function boot(env: Env, overrides: Partial<StartOptions> = {}): Promise<Boot> {
    const stderr = recordingStderr();
    const fake = fakeTimers();
    const result = await start({
      env,
      stderr,
      listen: false,
      ingestion: false,
      timers: fake.timers,
      defaultsPath,
      clock: () => new Date(T0),
      ...overrides,
    });
    if (result.ok) runnings.push(result.running);
    return { result, stderr, fake };
  }

  async function bootOk(env: Env = baseEnv(), overrides: Partial<StartOptions> = {}): Promise<Booted> {
    const { result, stderr, fake } = await boot(env, overrides);
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.text()}`);
    return { running: result.running, stderr, fake };
  }

  /** start() must refuse; returns what was written to stderr. */
  async function bootRefused(env: Env, overrides: Partial<StartOptions> = {}): Promise<string> {
    const { result, stderr } = await boot(env, overrides);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(Number.isInteger(result.exitCode)).toBe(true);
    expect(result.exitCode).not.toBe(0);
    return stderr.text();
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-start-')));
    sourceDir = path.join(tempRoot, 'source');
    loreDir = path.join(tempRoot, 'lore');
    trashDir = path.join(tempRoot, 'trash');
    fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'archive'));
    fs.mkdirSync(loreDir);
    fs.mkdirSync(trashDir);
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'b.txt'), B_CONTENT);
    defaultsPath = path.join(tempRoot, 'defaults.json');
    fs.writeFileSync(
      defaultsPath,
      JSON.stringify({ [RETENTION_DAYS]: '30', [SWEEP_INTERVAL]: '60', [VERIFY_INTERVAL]: '1440', ...INGESTION_DEFAULTS }),
    );
    runnings = [];
  });

  afterEach(async () => {
    for (const running of runnings) {
      try {
        await running.close();
      } catch {
        // cleanup only
      }
    }
    runnings = [];
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[4] 3 つのパスを設定して起動する', () => {
    it('F-001/AC-18 { ok: true, running } で、mode は http、degraded は空、GET /api/health は 200 {"status":"ok"}', async () => {
      const { result } = await boot(baseEnv());

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable');
      expect(result.running.mode).toBe('http');
      expect(result.running.degraded).toEqual([]);
      const response = await result.running.handle(new Request('http://localhost/api/health'));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'ok' });
    });

    it('F-001/AC-18 Lore の保管パス(環境変数 FILETTO_LORE_PATH)の下に filetto.db が在り、stderr に「起動を中止」が出ない', async () => {
      const { stderr } = await bootOk();

      expect(fs.existsSync(path.join(loreDir, 'filetto.db'))).toBe(true);
      expect(stderr.text()).not.toContain('起動を中止');
    });
  });

  describe('[5] Lore の保管パスが未設定', () => {
    it('F-001/AC-19 FILETTO_LORE_PATH が未設定のとき、{ ok: false, exitCode(0 でない整数)} で、stderr に FILETTO_LORE_PATH が出て、何も開かない', async () => {
      // The trash directory does not exist yet, so its creation would be visible.
      fs.rmdirSync(trashDir);
      const before = snapshot(tempRoot);

      const written = await bootRefused({ [SOURCE]: sourceDir, [TRASH]: trashDir });

      expect(written).toContain('FILETTO_LORE_PATH');
      expect(fs.readdirSync(loreDir)).toEqual([]);
      expect(fs.existsSync(trashDir)).toBe(false);
      expect(snapshot(tempRoot)).toEqual(before);
    });
  });

  describe('[6] 原本・ゴミ箱のパスが未設定', () => {
    it.each([[SOURCE], [TRASH]])(
      'F-001/AC-19 %s が未設定のとき、{ ok: false, exitCode } で、その名前が stderr に出て、何も開かない',
      async (variable) => {
        const before = snapshot(tempRoot);

        const written = await bootRefused(baseEnv({ [variable]: undefined }));

        expect(written).toContain(variable);
        expect(snapshot(tempRoot)).toEqual(before);
      },
    );

    it('F-001/AC-19 3 つとも未設定のとき、足りない名前がすべて stderr に出る(1 回の起動で分かる)', async () => {
      const before = snapshot(tempRoot);

      const written = await bootRefused({});

      expect(written).toContain('FILETTO_SOURCE_PATH');
      expect(written).toContain('FILETTO_LORE_PATH');
      expect(written).toContain('FILETTO_TRASH_PATH');
      expect(snapshot(tempRoot)).toEqual(before);
    });

    it('F-001/AC-19 Lore の保管パスとゴミ箱が未設定のとき、両方の名前が stderr に出る', async () => {
      const written = await bootRefused({ [SOURCE]: sourceDir });

      expect(written).toContain('FILETTO_LORE_PATH');
      expect(written).toContain('FILETTO_TRASH_PATH');
    });
  });

  describe('[7] 保持期間を解釈できない', () => {
    it.each([['abc'], ['0']])(
      'F-001/AC-30 FILETTO_TRASH_RETENTION_DAYS が %j のとき、{ ok: false, exitCode } で、stderr に名前と「解釈できない」が出て、filetto.db が作られない',
      async (value) => {
        const before = snapshot(tempRoot);

        const written = await bootRefused(baseEnv({ [RETENTION_DAYS]: value }));

        expect(written).toContain('FILETTO_TRASH_RETENTION_DAYS');
        expect(written).toContain('解釈できない');
        expect(fs.existsSync(path.join(loreDir, 'filetto.db'))).toBe(false);
        expect(snapshot(tempRoot)).toEqual(before);
      },
    );
  });

  describe('[8] そのほかの不正な設定', () => {
    it.each([
      ['FILETTO_PORT が abc', PORT, 'abc'],
      ['FILETTO_BASE_PATH が x', BASE_PATH, 'x'],
      ['FILETTO_VERIFY_INTERVAL_MINUTES が abc', VERIFY_INTERVAL, 'abc'],
    ])('Task-15 %s のとき、{ ok: false } で、その名前が stderr に出て、何も開かない', async (_label, variable, value) => {
      const before = snapshot(tempRoot);

      const written = await bootRefused(baseEnv({ [variable]: value }));

      expect(written).toContain(variable);
      expect(fs.existsSync(path.join(loreDir, 'filetto.db'))).toBe(false);
      expect(snapshot(tempRoot)).toEqual(before);
    });

    it('Task-15 FILETTO_TRASH_PATH が原本の中のとき、{ ok: false } で、FILETTO_TRASH_PATH が stderr に出て、何も開かない', async () => {
      const before = snapshot(tempRoot);

      const written = await bootRefused(baseEnv({ [TRASH]: path.join(sourceDir, 'trash') }));

      expect(written).toContain('FILETTO_TRASH_PATH');
      expect(fs.existsSync(path.join(sourceDir, 'trash'))).toBe(false);
      expect(fs.existsSync(path.join(loreDir, 'filetto.db'))).toBe(false);
      expect(snapshot(tempRoot)).toEqual(before);
    });
  });

  describe('[9] ゴミ箱と原本のボリューム', () => {
    /** 'volume-trash' for the trash directory (and below), 'volume-main' for everything else. */
    function splitVolumes(directory: string): unknown {
      const relative = path.relative(trashDir, path.resolve(directory));
      const inTrash = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
      return inTrash ? 'volume-trash' : 'volume-main';
    }

    it('Task-15 原本とゴミ箱で volumeOf が違う値を返すとき、{ ok: false } で、stderr に FILETTO_TRASH_PATH と「ボリューム」が出る', async () => {
      const written = await bootRefused(baseEnv(), { volumeOf: splitVolumes });

      expect(written).toContain('FILETTO_TRASH_PATH');
      expect(written).toContain('ボリューム');
    });

    it('Task-15 volumeOf が同じ値を返すときは起動する', async () => {
      const { result } = await boot(baseEnv(), { volumeOf: () => 'volume-main' });

      expect(result.ok).toBe(true);
    });
  });

  describe('[10] REST の経路がつながっている', () => {
    it('Task-15 削除・ゴミ箱の一覧・復元・移動・操作履歴が、起動したアプリで動く(どの記録も via は rest)', async () => {
      const { running } = await bootOk();

      const id = await deleteFile(running, 'docs/a.txt');
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(hashesUnder(trashDir)).toContain(sha256(A_CONTENT));

      const list = await trashBody(running);
      expect(list['retention']).toBe('days');
      expect(list['retentionDays']).toBe(30);
      expect((list['items'] as Json[]).map((item) => item['originalPath'])).toEqual(['docs/a.txt']);
      expect((list['items'] as Json[]).map((item) => item['id'])).toEqual([id]);

      const restored = await send(running, `/api/trash/${encodeURIComponent(id)}/restore`, { method: 'POST' });
      expect(restored.status).toBe(200);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);

      const moved = await sendMove(running, 'docs/a.txt', 'archive/a.txt');
      expect(moved.status).toBe(200);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(fs.readFileSync(sourceFile('archive/a.txt'), 'utf8')).toBe(A_CONTENT);

      const items = await historyItems(running);
      expect(items.map((item) => item['kind'])).toEqual(['move', 'restore', 'delete']);
      expect(items.map((item) => item['via'])).toEqual(['rest', 'rest', 'rest']);
    });
  });

  describe('[11] MCP がつながっている', () => {
    it('Task-15 POST /mcp の tools/list は 200 で、6 つのツールを返す', async () => {
      const { running } = await bootOk();

      const names = toolNames(await rpcResult(await rpc(running, 'tools/list', {})));

      expect(names).toHaveLength(6);
      expect([...names].sort()).toEqual([...MCP_TOOL_NAMES].sort());
    });

    it('Task-15 tools/call の delete_file でファイルがゴミ箱へ移動し、GET /api/history の最新の記録の via が mcp', async () => {
      const { running } = await bootOk();

      const result = await rpcResult(
        await rpc(running, 'tools/call', { name: 'delete_file', arguments: { path: 'docs/a.txt' } }),
      );

      expect(result['isError'] ?? false).toBe(false);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(hashesUnder(trashDir)).toContain(sha256(A_CONTENT));
      const items = await historyItems(running);
      expect(items.length).toBeGreaterThan(0);
      expect((items[0] as Json)['via']).toBe('mcp');
    });
  });

  describe('[12] ベースパスと許可するオリジン', () => {
    it('Task-15 FILETTO_BASE_PATH=/filetto で起動すると、/filetto/api/health が 200、/api/health が 404', async () => {
      const { running } = await bootOk(baseEnv({ [BASE_PATH]: '/filetto' }));

      expect((await send(running, '/filetto/api/health')).status).toBe(200);
      expect((await send(running, '/api/health')).status).toBe(404);
    });

    it('Task-15 FILETTO_ALLOWED_ORIGINS=https://app.example.com で起動すると、その Origin からの要求に Access-Control-Allow-Origin が付く', async () => {
      const origin = 'https://app.example.com';
      const { running } = await bootOk(baseEnv({ [ALLOWED_ORIGINS]: origin }));

      const response = await send(running, '/api/health', { headers: { origin } });

      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe(origin);
    });
  });

  describe('[13] 保持期間の巡回が始まる', () => {
    it('F-001/AC-7 期限を過ぎた項目は、timers を進めなくても、起動の後に一覧と実体から消え、stderr に削除前のパスを含む行が出る', async () => {
      const first = await bootOk(baseEnv(), { clock: () => new Date(T0) });
      await deleteFile(first.running, 'docs/a.txt');
      expect(await trashPaths(first.running)).toEqual(['docs/a.txt']);
      expect(hashesUnder(trashDir)).toContain(sha256(A_CONTENT));
      await first.running.close();

      const second = await bootOk(baseEnv(), { clock: () => new Date(T0 + 31 * DAY_MS) });
      await waitFor('the expired item to leave the list', async () => (await trashPaths(second.running)).length === 0);
      await waitFor('the sweep to be recorded on stderr', () => second.stderr.text().includes('docs/a.txt'));

      expect(await trashPaths(second.running)).toEqual([]);
      expect(hashesUnder(trashDir)).not.toContain(sha256(A_CONTENT));
      const line = second.stderr
        .text()
        .split(/\r?\n/)
        .find((candidate) => candidate.includes('docs/a.txt'));
      expect(line).toBeDefined();
    });
  });

  describe('[14] 無期限', () => {
    it('F-001/AC-7 F-001/AC-9 FILETTO_TRASH_RETENTION_DAYS=unlimited で起動すると、100 年前に削除した項目も消えず、GET /api/trash の retention は unlimited', async () => {
      const hundredYearsAgo = Date.parse('1926-01-02T03:04:05.678Z');
      const first = await bootOk(baseEnv({ [RETENTION_DAYS]: 'unlimited' }), { clock: () => new Date(hundredYearsAgo) });
      await deleteFile(first.running, 'docs/a.txt');
      await first.running.close();

      const second = await bootOk(baseEnv({ [RETENTION_DAYS]: 'unlimited' }), { clock: () => new Date(T0) });
      // There is no completion to wait for; the list is checked repeatedly over a short while.
      for (let round = 0; round < 20; round += 1) {
        expect(await trashPaths(second.running)).toEqual(['docs/a.txt']);
        await sleep(WAIT_STEP_MS);
      }

      const list = await trashBody(second.running);
      expect(list['retention']).toBe('unlimited');
      expect((list['items'] as Json[]).map((item) => item['originalPath'])).toEqual(['docs/a.txt']);
      expect(hashesUnder(trashDir)).toContain(sha256(A_CONTENT));
    });
  });

  describe('[15] 巡回の間隔', () => {
    it('F-001/AC-7 timers.setInterval に、既定値のファイルの巡回の間隔("60" 分 = 3600000 ms)で登録される', async () => {
      const { fake } = await bootOk();

      expect(fake.registered.map((entry) => entry.ms)).toContain(3_600_000);
    });

    it('F-001/AC-7 FILETTO_TRASH_SWEEP_INTERVAL_MINUTES=5 なら 300000 ms で登録される', async () => {
      const { fake } = await bootOk(baseEnv({ [SWEEP_INTERVAL]: '5' }));

      const intervals = fake.registered.map((entry) => entry.ms);
      expect(intervals).toContain(300_000);
      expect(intervals).not.toContain(3_600_000);
    });
  });

  describe('[16] 定期検証の間隔', () => {
    it('F-001/AC-20 timers.setInterval に、既定値のファイルの検証の間隔("1440" 分 = 86400000 ms)で登録される', async () => {
      const { fake } = await bootOk();

      expect(fake.registered.map((entry) => entry.ms)).toContain(86_400_000);
    });

    it('F-001/AC-20 FILETTO_VERIFY_INTERVAL_MINUTES=30 なら 1800000 ms で登録される', async () => {
      const { fake } = await bootOk(baseEnv({ [VERIFY_INTERVAL]: '30' }));

      const intervals = fake.registered.map((entry) => entry.ms);
      expect(intervals).toContain(1_800_000);
      expect(intervals).not.toContain(86_400_000);
    });
  });

  describe('[17] バージョンの保管を開けない', () => {
    it('F-001/AC-22 Lore の保管パスの下の repo がファイルのとき、起動は成功し、degraded が versions を含み、検索と閲覧と削除は動き、GET /api/versions は 503', async () => {
      fs.writeFileSync(path.join(loreDir, 'repo'), 'this is a file, not a directory\n');

      const { result, stderr } = await boot(baseEnv());

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable');
      const running = result.running;
      expect(running.degraded).toContain('versions');
      expect(stderr.text()).toContain('バージョン');
      expect((await send(running, '/api/health')).status).toBe(200);
      expect((await send(running, '/api/files?path=')).status).toBe(200);
      await expectErrorCode(
        await send(running, `/api/versions?path=${encodeURIComponent('docs/a.txt')}`),
        503,
        'versions-unavailable',
      );
      const deleted = await send(running, filesUrl('docs/a.txt'), { method: 'DELETE' });
      expect(deleted.status).toBe(200);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(hashesUnder(trashDir)).toContain(sha256(A_CONTENT));
    });
  });

  describe('[18] 台帳を開けない', () => {
    it('F-001/AC-22 Lore の保管パスの下の filetto.db がディレクトリのとき、起動は成功し、degraded が ledger を含み、検索と閲覧は動き、台帳の要る操作は 503 で、原本は変わらない', async () => {
      fs.mkdirSync(path.join(loreDir, 'filetto.db'));

      const { result, stderr } = await boot(baseEnv());

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable');
      const running = result.running;
      expect(running.degraded).toContain('ledger');
      expect(stderr.text()).toContain('台帳');
      const before = snapshot(sourceDir);
      expect((await send(running, '/api/health')).status).toBe(200);
      expect((await send(running, '/api/files?path=')).status).toBe(200);
      expect((await send(running, filesUrl('docs/a.txt'), { method: 'DELETE' })).status).toBe(503);
      expect((await send(running, '/api/trash')).status).toBe(503);
      expect((await sendMove(running, 'docs/a.txt', 'archive/a.txt')).status).toBe(503);
      expect((await send(running, '/api/history')).status).toBe(503);
      expect(snapshot(sourceDir)).toEqual(before);
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
    });
  });

  describe('[19] 閉じる', () => {
    it('Task-15 close() の後、timers.clearInterval が、登録した handle のそれぞれで呼ばれている', async () => {
      const { running, fake } = await bootOk();
      expect(fake.registered.length).toBeGreaterThan(0);

      await running.close();

      for (const entry of fake.registered) {
        expect(fake.cleared).toContain(entry.handle);
      }
    });

    it('Task-15 close() を 2 回呼んでも例外にならない', async () => {
      const { running } = await bootOk();

      await running.close();
      await expect(running.close()).resolves.toBeUndefined();
    });

    it('Task-15 close() の後、Lore の保管パスと一時ディレクトリを消せる(ファイルを掴んだままにしない)', async () => {
      const { running } = await bootOk();
      await deleteFile(running, 'docs/a.txt');

      await running.close();

      // A handle that is still held does not go away by retrying; the retries only absorb scanners touching new files.
      expect(() => fs.rmSync(loreDir, { recursive: true, maxRetries: 5, retryDelay: 100 })).not.toThrow();
      expect(fs.existsSync(loreDir)).toBe(false);
      expect(() => fs.rmSync(tempRoot, { recursive: true, maxRetries: 5, retryDelay: 100 })).not.toThrow();
      expect(fs.existsSync(tempRoot)).toBe(false);
    });
  });

  describe('[20] 閉じて、もう一度起動する', () => {
    it('Task-15 同じ環境変数でもう一度 start すると、ゴミ箱の項目と操作履歴が残っている', async () => {
      const first = await bootOk();
      const id = await deleteFile(first.running, 'docs/a.txt');
      await first.running.close();

      const second = await bootOk();

      const list = await trashBody(second.running);
      expect((list['items'] as Json[]).map((item) => item['id'])).toEqual([id]);
      expect((list['items'] as Json[]).map((item) => item['originalPath'])).toEqual(['docs/a.txt']);
      const items = await historyItems(second.running);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ kind: 'delete', via: 'rest' });
    });
  });

  describe('[21] 待ち受け', () => {
    it('Task-15 listen を渡さず(既定は true)FILETTO_PORT を空いているポートにすると、address がそのポートで、fetch が 200。close() の後は接続できない', async () => {
      const port = await freePort();
      const stderr = recordingStderr();
      const fake = fakeTimers();

      const result = await start({
        env: baseEnv({ [PORT]: String(port) }),
        stderr,
        ingestion: false,
        timers: fake.timers,
        defaultsPath,
      });
      if (result.ok) runnings.push(result.running);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('unreachable');
      expect(result.running.mode).toBe('http');
      expect(result.running.address?.port).toBe(port);
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'ok' });

      await result.running.close();

      expect(await canConnect(port)).toBe(false);
    });

    it('Task-15 listen: false のとき、address は undefined', async () => {
      const { running } = await bootOk();

      expect(running.address).toBeUndefined();
    });
  });

  describe('MCP の stdio(--mcp-stdio)', () => {
    interface Stdio {
      readonly running: Running;
      readonly stdin: PassThrough;
      readonly out: LineCollector;
      readonly stderr: RecordingStderr;
    }

    const INITIALIZE =
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}';

    async function bootStdio(): Promise<Stdio> {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const out = collectLines(stdout);
      const { running, stderr } = await bootOk(baseEnv(), { argv: ['--mcp-stdio'], stdio: { stdin, stdout } });
      return { running, stdin, out, stderr };
    }

    /** Waits for the JSON-RPC response with the given id and returns it. */
    async function responseTo(out: LineCollector, id: number): Promise<Json> {
      const find = (): Json | undefined =>
        out.lines.map((line) => parsedOrUndefined(line)).find((message) => message !== undefined && message['id'] === id);
      await waitFor(`the response to the request ${id}`, () => find() !== undefined);
      return find() as Json;
    }

    async function initialize(stdio: Stdio): Promise<void> {
      stdio.stdin.write(`${INITIALIZE}\n`);
      await responseTo(stdio.out, 1);
      stdio.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    }

    describe('[22] 標準入出力で話す', () => {
      it('Task-15 mode は mcp-stdio、address は undefined', async () => {
        const { running } = await bootStdio();

        expect(running.mode).toBe('mcp-stdio');
        expect(running.address).toBeUndefined();
      });

      it('Task-15 stdin へ initialize の 1 行を書くと、stdout に "id":1 を含む JSON の 1 行が返る', async () => {
        const stdio = await bootStdio();

        stdio.stdin.write(`${INITIALIZE}\n`);
        await waitFor('a line with "id":1', () => stdio.out.lines.some((line) => line.includes('"id":1')));

        const line = stdio.out.lines.find((candidate) => candidate.includes('"id":1')) as string;
        const message: unknown = JSON.parse(line);
        expect(isObject(message)).toBe(true);
        expect((message as Json)['id']).toBe(1);
      });

      it('Task-15 続けて notifications/initialized と tools/list を送ると、6 つのツールの名前が返り、stdout に JSON-RPC 以外の行が出ない', async () => {
        const stdio = await bootStdio();
        await initialize(stdio);

        stdio.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
        const response = await responseTo(stdio.out, 2);

        expect(isObject(response['result'])).toBe(true);
        const names = toolNames(response['result'] as Json);
        expect(names).toHaveLength(6);
        expect([...names].sort()).toEqual([...MCP_TOOL_NAMES].sort());
        expect(stdio.out.lines.length).toBeGreaterThanOrEqual(2);
        for (const line of stdio.out.lines) {
          const message = parsedOrUndefined(line);
          expect(message, line).toBeDefined();
          expect((message as Json)['jsonrpc'], line).toBe('2.0');
        }
        expect(stdio.out.rest()).toBe('');
      });
    });

    describe('[23] 同じ層がつながっている', () => {
      it('Task-15 tools/call の delete_file を送ると、ファイルがゴミ箱へ移動する', async () => {
        const stdio = await bootStdio();
        await initialize(stdio);

        stdio.stdin.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'delete_file', arguments: { path: 'docs/a.txt' } },
          })}\n`,
        );
        const response = await responseTo(stdio.out, 3);

        expect(isObject(response['result'])).toBe(true);
        expect((response['result'] as Json)['isError'] ?? false).toBe(false);
        expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
        expect(hashesUnder(trashDir)).toContain(sha256(A_CONTENT));
      });

      it('F-001/AC-19 --mcp-stdio のときも、設定が足りなければ { ok: false } で stderr に出て、stdout には何も出ない', async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const out = collectLines(stdout);

        const written = await bootRefused(
          { [SOURCE]: sourceDir, [TRASH]: trashDir },
          { argv: ['--mcp-stdio'], stdio: { stdin, stdout } },
        );
        // Lets anything already written to the stream arrive.
        await sleep(WAIT_STEP_MS);

        expect(written).toContain('FILETTO_LORE_PATH');
        expect(out.raw()).toBe('');
      });
    });
  });

  describe('[24] 起動の記録', () => {
    function nonEmptyLines(text: string): string[] {
      return text.split(/\r?\n/).filter((line) => line.trim() !== '');
    }

    it('Task-15 起動の成功のとき(listen: false)、stderr に 1 行以上の起動の記録が出る', async () => {
      const { stderr } = await bootOk();

      expect(nonEmptyLines(stderr.text()).length).toBeGreaterThanOrEqual(1);
    });

    it('Task-15 待ち受けているとき、stderr に待ち受け先(ポート番号)を含む行が出る', async () => {
      const port = await freePort();

      const { stderr } = await bootOk(baseEnv({ [PORT]: String(port) }), { listen: true });

      expect(nonEmptyLines(stderr.text()).some((line) => line.includes(String(port)))).toBe(true);
    });

    it('Task-15 stderr に、環境変数の値を丸ごと並べる行は出ない(FILETTO_ALLOWED_ORIGINS の値が現れない)', async () => {
      const secret = 'https://secret-origin.example';

      const { stderr } = await bootOk(baseEnv({ [ALLOWED_ORIGINS]: secret }));

      expect(nonEmptyLines(stderr.text()).length).toBeGreaterThanOrEqual(1);
      expect(stderr.text()).not.toContain(secret);
    });
  });
});
