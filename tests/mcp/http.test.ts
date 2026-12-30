import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import type { Retention } from '../../src/config/retention.js';
import { openFileMover } from '../../src/files/index.js';
import type { FileMover } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { MCP_TOOL_NAMES, createMcpHttpHandler, createMcpServer } from '../../src/mcp/index.js';
import type { McpDeps } from '../../src/mcp/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';
import { openTrash } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

const LOCAL_HOST = '127.0.0.1:8787';
const OPENAPI = '/api/openapi.json';
const MCP_PATH = '/mcp';
const CLOCK_VALUE = '2026-01-02T03:04:05.678Z';
const DAYS_30: Retention = { kind: 'days', days: 30 };
const A_CONTENT = 'content of docs/a.txt \u2014 zzq-1\n';
const README_CONTENT = 'hello filetto\n';
const PHYSICAL_DELETE_WORDS = ['purge', 'erase', 'destroy', 'unlink', 'permanent', 'sweep', 'wipe'];

type Json = Record<string, unknown>;

interface RequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly host?: string;
  readonly body?: string;
}

interface Connection {
  readonly client: Client;
  readonly server: { close(): Promise<void> };
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

async function send(app: Hono, target: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  headers['host'] = options.host ?? LOCAL_HOST;
  const init: RequestInit = { method: options.method ?? 'GET', headers };
  if (options.body !== undefined) init.body = options.body;
  return await app.request(target, init);
}

/** POST of one JSON-RPC 2.0 request to the MCP endpoint. */
async function rpc(
  app: Hono,
  method: string,
  params: Json,
  options: RequestOptions = {},
  target: string = MCP_PATH,
): Promise<Response> {
  return await send(app, target, {
    ...options,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(options.headers ?? {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The response must be a 200 JSON-RPC response with a `result`; returns the `result`. */
async function rpcResult(response: Response): Promise<Json> {
  expect(response.status).toBe(200);
  const body: unknown = JSON.parse(await response.text());
  expect(isObject(body)).toBe(true);
  expect(isObject((body as Json)['result'])).toBe(true);
  return (body as Json)['result'] as Json;
}

/** The response must be an error of the promised shape of the REST API. */
async function expectError(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  const body = JSON.parse(await response.text()) as { error?: { code?: unknown; message?: unknown } };
  expect(typeof body.error).toBe('object');
  expect(body.error).not.toBeNull();
  expect(body.error?.code).toBe(code);
  expect(typeof body.error?.message).toBe('string');
}

function toolNames(result: Json): string[] {
  expect(Array.isArray(result['tools'])).toBe(true);
  return (result['tools'] as Json[]).map((tool) => tool['name'] as string);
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

describe('MCP の HTTP の経路(POST /mcp)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledger: Ledger;
  let source: SourceRoot;
  let history: History;
  let mover: FileMover;
  let trash: Trash;
  let deps: McpDeps;
  let app: Hono;
  let connections: Connection[];

  const clock = (): Date => new Date(CLOCK_VALUE);

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  /** Everything below the temporary root except the ledger's own files. */
  function snapshotAll(): string[] {
    return snapshot(tempRoot).filter((line) => !line.includes(' ledger/'));
  }

  function makeApp(extra: Json = {}): Hono {
    return createApp({
      source,
      trash,
      mover,
      history,
      retention: DAYS_30,
      clock,
      mcp: createMcpHttpHandler(deps),
      ...extra,
    });
  }

  async function deleteOverHttp(target: Hono, relativePath: string, options: RequestOptions = {}): Promise<Response> {
    return await rpc(target, 'tools/call', { name: 'delete_file', arguments: { path: relativePath } }, options);
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-mcp-http-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
    fs.mkdirSync(trashDir);
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), README_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);

    connections = [];
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    source = await openSourceRoot(sourceDir);
    history = openHistory({ ledger, clock });
    mover = openFileMover({ source, history });
    trash = await openTrash({ source, trashPath: trashDir, ledger, clock, history });
    deps = { trash, mover, retention: DAYS_30, clock };
    app = makeApp();
  });

  afterEach(async () => {
    for (const { client, server } of connections) {
      try {
        await client.close();
      } catch {
        // cleanup only
      }
      try {
        await server.close();
      } catch {
        // cleanup only
      }
    }
    connections = [];
    try {
      ledger.close();
    } catch {
      // cleanup only
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[18] tools/list(ステートレス、応答は JSON)', () => {
    it('F-001/AC-4 initialize を先に送らなくても、tools/list は 200 で、result.tools の名前の集合が MCP_TOOL_NAMES と一致する', async () => {
      const response = await rpc(app, 'tools/list', {});

      const result = await rpcResult(response);
      expect(toolNames(result).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    });

    it('F-001/AC-4 応答の content-type は application/json を含み(text/event-stream でない)、mcp-session-id のヘッダーが無い', async () => {
      const response = await rpc(app, 'tools/list', {});

      expect(response.status).toBe(200);
      const contentType = response.headers.get('content-type') ?? '';
      expect(contentType).toContain('application/json');
      expect(contentType).not.toContain('text/event-stream');
      expect(response.headers.get('mcp-session-id')).toBeNull();
    });
  });

  describe('[19] tools/call(delete_file)', () => {
    it('F-001/AC-3 ファイルがゴミ箱へ移動する(原本から無くなり、ゴミ箱に同じ内容のファイルが在る)', async () => {
      const response = await deleteOverHttp(app, 'docs/a.txt');

      const result = await rpcResult(response);
      expect(result['isError'] ?? false).toBe(false);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(hashesUnder(trashDir)).toEqual([sha256(Buffer.from(A_CONTENT))]);
      expect((await trash.list()).map((item) => item.originalPath)).toEqual(['docs/a.txt']);
    });

    it('F-001/AC-3 result.structuredContent のキーの集合が、同じ操作を InMemoryTransport 経由で行ったときと同じ', async () => {
      const server = createMcpServer(deps);
      const client = new Client({ name: 'filetto-test-client', version: '0.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      connections.push({ client, server });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const inMemory = (await client.callTool({ name: 'delete_file', arguments: { path: 'readme.txt' } })) as Json;
      expect(inMemory['isError'] ?? false).toBe(false);
      expect(isObject(inMemory['structuredContent'])).toBe(true);

      const result = await rpcResult(await deleteOverHttp(app, 'docs/a.txt'));

      expect(result['isError'] ?? false).toBe(false);
      expect(isObject(result['structuredContent'])).toBe(true);
      const overHttp = result['structuredContent'] as Json;
      expect(Object.keys(overHttp).sort()).toEqual(Object.keys(inMemory['structuredContent'] as Json).sort());
      expect(overHttp['originalPath']).toBe('docs/a.txt');
    });
  });

  describe('[20] Host と Origin の検査', () => {
    it('Task-10 Host が evil.example の POST /mcp は 403(forbidden-host)で、delete_file は実行されない', async () => {
      const before = snapshotAll();

      const response = await deleteOverHttp(app, 'docs/a.txt', { host: 'evil.example' });

      await expectError(response, 403, 'forbidden-host');
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(snapshotAll()).toEqual(before);
      expect(await trash.list()).toEqual([]);
    });

    it('Task-10 Origin が https://evil.example の POST /mcp は 403(forbidden-origin)で、delete_file は実行されない', async () => {
      const before = snapshotAll();

      const response = await deleteOverHttp(app, 'docs/a.txt', { headers: { origin: 'https://evil.example' } });

      await expectError(response, 403, 'forbidden-origin');
      expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      expect(snapshotAll()).toEqual(before);
      expect(await trash.list()).toEqual([]);
    });

    it('Task-10 Origin が http://localhost:5173 の POST /mcp は通る(tools/list が 200)', async () => {
      const response = await rpc(app, 'tools/list', {}, { headers: { origin: 'http://localhost:5173' } });

      const result = await rpcResult(response);
      expect(toolNames(result).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    });
  });

  describe('[21] deps.mcp を渡さない', () => {
    it('Task-10 deps.mcp を渡さない createApp では、POST /mcp は 404 で、何も変わらない', async () => {
      const plain = createApp({ source, trash, mover, history, retention: DAYS_30, clock });
      const before = snapshotAll();

      const response = await deleteOverHttp(plain, 'docs/a.txt');

      expect(response.status).toBe(404);
      expect(snapshotAll()).toEqual(before);
    });
  });

  describe('[22] ベースパス', () => {
    it('Task-10 basePath: /filetto の下では、POST /filetto/mcp が応える', async () => {
      const based = makeApp({ basePath: '/filetto' });

      const response = await rpc(based, 'tools/list', {}, {}, `/filetto${MCP_PATH}`);

      const result = await rpcResult(response);
      expect(toolNames(result).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    });

    it('Task-10 basePath: /filetto の下では、POST /mcp は 404 で、何も変わらない', async () => {
      const based = makeApp({ basePath: '/filetto' });
      const before = snapshotAll();

      const response = await deleteOverHttp(based, 'docs/a.txt');

      expect(response.status).toBe(404);
      expect(snapshotAll()).toEqual(before);
    });
  });

  describe('[23] REST と MCP を合わせて、物理削除の操作が無い', () => {
    it('F-001/AC-4 listApiRoutes のうちメソッドが DELETE の経路は /api/files と /api/folders だけ', () => {
      const deletes = listApiRoutes(app)
        .filter((route) => route.method.toUpperCase() === 'DELETE')
        .map((route) => route.path);

      expect(deletes).toEqual(['/api/files', '/api/folders']);
    });

    it('F-001/AC-4 DELETE /api/files?path=… を呼んだ後、ゴミ箱のディレクトリにその内容のファイルが在る', async () => {
      const response = await send(app, `/api/files?path=${encodeURIComponent('docs/a.txt')}`, { method: 'DELETE' });

      expect(response.status).toBe(200);
      expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
      expect(hashesUnder(trashDir)).toContain(sha256(Buffer.from(A_CONTENT)));
    });

    it('F-001/AC-4 listApiRoutes のどの経路のパスにも、MCP のツールの名前にも、物理削除に当たる語が無い', async () => {
      const routePaths = listApiRoutes(app).map((route) => route.path);
      const names = toolNames(await rpcResult(await rpc(app, 'tools/list', {})));
      expect(routePaths.length).toBeGreaterThan(0);
      expect(names.length).toBeGreaterThan(0);

      const offending = [...routePaths, ...names].filter((name) =>
        PHYSICAL_DELETE_WORDS.some((word) => name.toLowerCase().includes(word)),
      );

      expect(offending).toEqual([]);
    });
  });

  describe('[24] /mcp は REST の API の一覧に載らない', () => {
    it('Task-10 /mcp は listApiRoutes に含まれない', () => {
      const routePaths = listApiRoutes(app).map((route) => route.path);

      expect(routePaths.length).toBeGreaterThan(0);
      expect(routePaths.filter((routePath) => routePath === MCP_PATH || routePath.endsWith(MCP_PATH))).toEqual([]);
    });

    it('Task-10 GET /api/openapi.json の文書の paths に /mcp が無い', async () => {
      const response = await send(app, OPENAPI);

      expect(response.status).toBe(200);
      const document: unknown = await response.json();
      expect(isObject(document)).toBe(true);
      expect(isObject((document as Json)['paths'])).toBe(true);
      const paths = Object.keys((document as Json)['paths'] as Json);
      expect(paths.length).toBeGreaterThan(0);
      expect(paths.filter((key) => key === MCP_PATH || key.endsWith(MCP_PATH))).toEqual([]);
    });
  });
});
