import * as fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelFiles } from '../../src/embed/index.js';
import type { ExtractionResult } from '../../src/extract/index.js';
import type { Ingestion, IngestionParts } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** Modification times of files that were finished long before the scan */
const OLD = new Date('2026-01-02T03:04:05.000Z');
const LATER = new Date('2026-02-03T04:05:06.000Z');
/** Upper limit of every wait. Reached only when the test fails. Shorter than LEASE_MS */
const WAIT = { timeout: 8000, interval: 10 };
const SHORT_SCAN_MS = 20;
/** No second scan happens while a test runs */
const LONG_SCAN_MS = 3_600_000;
const LEASE_INTERVAL_MS = 20;
/** Never expires while a test runs: only close() can hand the role over */
const LEASE_MS = 30_000;
const NO_MODEL: ModelFiles = { status: 'unavailable', message: 'no model in this test' };

type Kind = 'http' | 'mcp-stdio';
type Json = Record<string, unknown>;

/** The options and the ingestion with the items that this task adds */
interface LeaseOptions {
  readonly parts?: IngestionParts;
  readonly scanIntervalMs?: number;
  readonly leaseMs?: number;
  readonly leaseIntervalMs?: number;
}
type IngestionWithRole = Ingestion & { role?(): 'leader' | 'follower' };

interface SearchBody {
  readonly mode: string;
  readonly pending: number;
  readonly failed: number;
  readonly unprocessed: readonly { readonly path: string; readonly reason: string }[];
  readonly hits: readonly { readonly text: string; readonly files: readonly { readonly id: string; readonly path: string }[] }[];
}

interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Texts about the same thing have the same vector, although they share no word. */
const vectorOf = (text: string): Float32Array => (/apple|apricot|cherry|fruit/.test(text) ? Float32Array.of(1, 0) : Float32Array.of(0, 1));

/**
 * Fakes of the parts that would start processes or use the network, one set for each Filetto. The content decides the
 * result: 'fail:<reason> ...' fails, and 'hold ...' waits for `held`.
 */
class FakeParts {
  readonly held: Gate = gate();
  /** The originals that this Filetto extracted. The warm-up picture is not an original */
  readonly extracted: { readonly name: string; readonly at: number }[] = [];
  readonly embedded: string[] = [];
  model: ModelFiles = NO_MODEL;

  names(): string[] {
    return this.extracted.map((item) => item.name).sort();
  }

  readonly parts: IngestionParts = {
    openExtractor: () => ({
      versions: { extractor: 'fake 1' },
      extract: async ({ name, content }): Promise<ExtractionResult> => {
        if (name.endsWith('.png')) return { status: 'ok', segments: [{ text: 'ocr', position: null }], usedOcr: true, durationMs: 1 };
        this.extracted.push({ name, at: Date.now() });
        const text = Buffer.from(content).toString('utf8');
        if (text.startsWith('hold')) await this.held.opened;
        const reason = /^fail:(timeout|crashed|error|empty)/.exec(text)?.[1] as 'timeout' | 'crashed' | 'error' | 'empty' | undefined;
        if (reason !== undefined) return { status: 'failed', reason, message: 'failed on purpose', durationMs: 1 };
        return { status: 'ok', segments: [{ text, position: { kind: 'order', index: 1 } }], usedOcr: false, durationMs: 1 };
      },
      close: async () => undefined,
    }),
    ensureModelFiles: async () => this.model,
    openEmbedder: () => ({
      dimensions: 2,
      versions: { model: 'fake 1' },
      embedPassages: async (texts) => {
        this.embedded.push(...texts);
        return texts.map(vectorOf);
      },
      embedQuery: async (text) => vectorOf(text),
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
  };
}

/** One started Filetto */
interface Filetto {
  readonly running: Running;
  readonly fake: FakeParts;
  readonly stdin: PassThrough;
  /** Everything written to the standard output so far */
  stdout(): string;
}

interface BootOptions extends Omit<LeaseOptions, 'parts'> {
  readonly model?: ModelFiles;
}

const pathsIn = (body: SearchBody): string[] => body.hits.flatMap((hit) => hit.files.map((file) => file.path)).sort();

function ingestionOf(filetto: Filetto): Ingestion {
  if (filetto.running.ingestion === undefined) throw new Error('running.ingestion must be present');
  return filetto.running.ingestion;
}

const roleOf = (filetto: Filetto): string | undefined => (ingestionOf(filetto) as IngestionWithRole).role?.();

async function send(filetto: Filetto, target: string, method = 'GET', body?: unknown): Promise<Response> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  return await filetto.running.handle(new Request(`http://localhost${target}`, init));
}

async function search(filetto: Filetto, q: string): Promise<SearchBody> {
  const response = await send(filetto, `/api/search?${new URLSearchParams({ q }).toString()}`);
  expect(response.status).toBe(200);
  return (await response.json()) as SearchBody;
}

const pathsOf = async (filetto: Filetto, q: string): Promise<string[]> => pathsIn(await search(filetto, q));

async function untilFound(filetto: Filetto, q: string, paths: readonly string[]): Promise<void> {
  await vi.waitFor(async () => expect(await pathsOf(filetto, q)).toEqual(paths), WAIT);
}

async function untilLeader(filetto: Filetto): Promise<void> {
  await vi.waitFor(() => expect(roleOf(filetto)).toBe('leader'), WAIT);
}

async function remove(filetto: Filetto, target: string): Promise<void> {
  expect((await send(filetto, `/api/files?path=${encodeURIComponent(target)}`, 'DELETE')).status).toBe(200);
}

async function move(filetto: Filetto, from: string, to: string): Promise<void> {
  expect((await send(filetto, '/api/files/move', 'POST', { from, to })).status).toBe(200);
}

/** Every line of the standard output, which must be JSON-RPC. */
function messagesOf(filetto: Filetto): Json[] {
  return filetto
    .stdout()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const message = JSON.parse(line) as Json;
      expect(message['jsonrpc'], line).toBe('2.0');
      return message;
    });
}

async function requestOverStdio(filetto: Filetto, id: number, method: string, params: Json): Promise<Json> {
  filetto.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return await vi.waitFor(() => {
    // A line may still be incomplete
    expect(filetto.stdout()).toMatch(/\n$/);
    const response = messagesOf(filetto).find((message) => message['id'] === id);
    if (response === undefined) throw new Error(`no response to the request ${id} yet`);
    return response;
  }, WAIT);
}

async function initialize(filetto: Filetto): Promise<void> {
  await requestOverStdio(filetto, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  filetto.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
}

async function callTool(filetto: Filetto, id: number, name: string, args: Json): Promise<void> {
  const { result } = (await requestOverStdio(filetto, id, 'tools/call', { name, arguments: args })) as { result?: { isError?: boolean } };
  expect(result).toBeDefined();
  expect(result?.isError ?? false).toBe(false);
}

describe('取り込みを 1 つのプロセスにする(ingestion_lease)と、標準入出力での取り込み', () => {
  let tempRoot: string;
  let sourceDir: string;
  let derivedPath: string;
  let filettos: Filetto[];
  let releases: (() => void)[];

  function put(relativePath: string, content: string, modifiedAt: Date = OLD): void {
    const target = path.join(sourceDir, relativePath);
    fs.writeFileSync(target, content);
    fs.utimesSync(target, modifiedAt, modifiedAt);
  }

  async function boot(kind: Kind, scanIntervalMs: number, options: BootOptions = {}): Promise<Filetto> {
    const { model, ...lease } = { leaseMs: LEASE_MS, leaseIntervalMs: LEASE_INTERVAL_MS, ...options };
    return await bootWith(kind, { scanIntervalMs, ...lease }, model);
  }

  async function bootWith(kind: Kind, lease: LeaseOptions, model: ModelFiles = NO_MODEL): Promise<Filetto> {
    const fake = new FakeParts();
    fake.model = model;
    releases.push(() => fake.held.open());
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let written = '';
    stdout.on('data', (chunk: Buffer) => (written += chunk.toString('utf8')));
    const stderr: string[] = [];
    const ingestion: LeaseOptions = { parts: fake.parts, ...lease };
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: sourceDir,
        FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
        FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
        FILETTO_DERIVED_PATH: derivedPath,
      },
      stderr: { write: (text: string) => stderr.push(text) },
      listen: false,
      ingestion,
      ...(kind === 'mcp-stdio' ? { argv: ['--mcp-stdio'], stdio: { stdin, stdout } } : {}),
    });
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
    const filetto: Filetto = { running: result.running, fake, stdin, stdout: () => written };
    filettos.push(filetto);
    expect(result.running.degraded, stderr.join('')).toEqual([]);
    expect(result.running.mode).toBe(kind);
    return filetto;
  }

  /** Starts two, one after the other, and checks which one ingests. */
  async function bootPair(kinds: readonly [Kind, Kind], scans: readonly [number, number], options: BootOptions = {}): Promise<{ leader: Filetto; follower: Filetto }> {
    const leader = await boot(kinds[0], scans[0], options);
    expect(roleOf(leader)).toBe('leader');
    const follower = await boot(kinds[1], scans[1], options);
    expect([roleOf(leader), roleOf(follower)]).toEqual(['leader', 'follower']);
    return { leader, follower };
  }

  /** Looks into derived.db through a separate connection. */
  function withDerived<T>(use: (ledger: Ledger) => T): T {
    const ledger = openLedger({ path: path.join(derivedPath, 'derived.db') });
    try {
      return use(ledger);
    } finally {
      ledger.close();
    }
  }

  /** The leader renews at the interval at which the others check, so its renewals count the rounds. */
  async function untilRounds(count: number): Promise<void> {
    const seen = new Set<number>();
    await vi.waitFor(() => {
      const row = withDerived((ledger) => ledger.get<{ renewed_at: number }>('SELECT renewed_at FROM ingestion_lease WHERE id = 1'));
      if (row !== undefined) seen.add(Number(row.renewed_at));
      expect(seen.size).toBeGreaterThan(count);
    }, WAIT);
  }

  /** Leaves the row of a Filetto that is not running. The table must exist already. */
  function writeLease(renewedAt: number): void {
    withDerived((ledger) =>
      ledger.run(
        'INSERT INTO ingestion_lease(id, owner, renewed_at) VALUES(1, ?, ?) ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, renewed_at = excluded.renewed_at',
        'a process that is gone',
        renewedAt,
      ),
    );
  }

  /** Runs once and closes: the tables exist and the files so far are processed. */
  async function processOnce(): Promise<void> {
    const once = await boot('http', LONG_SCAN_MS);
    await ingestionOf(once).settled();
    await once.running.close();
  }

  /** Makes the reading of one original wait, so that the scan stops in the middle. */
  function holdReading(name: string): { readonly reached: Promise<void>; release(): void } {
    const reached = gate();
    const released = gate();
    const original = fsPromises.open;
    const spy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      if (path.basename(String(args[0])) === name) {
        reached.open();
        await released.opened;
      }
      return await original(...args);
    });
    syncBuiltinESMExports();
    const release = (): void => {
      released.open();
      spy.mockRestore();
      syncBuiltinESMExports();
    };
    releases.push(release);
    return { reached: reached.opened, release };
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-shared-')));
    sourceDir = path.join(tempRoot, 'source');
    derivedPath = path.join(tempRoot, 'derived');
    fs.mkdirSync(sourceDir);
    filettos = [];
    releases = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const release of releases) release();
    for (const { running } of filettos) {
      try {
        await running.close();
      } catch {
        // cleanup only
      }
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('標準入出力の MCP だけで起動したとき', () => {
    it('F-003/AC-48 文書を取り込み、検索の候補に含める。後から置いた文書も見つかる', async () => {
      put('a.txt', 'apple');
      const filetto = await boot('mcp-stdio', SHORT_SCAN_MS);

      await ingestionOf(filetto).settled();
      expect((await ingestionOf(filetto).search.search('apple')).hits.flatMap((hit) => hit.paths)).toEqual(['a.txt']);
      expect(await pathsOf(filetto, 'apple')).toEqual(['a.txt']);

      put('b.txt', 'banana');
      await untilFound(filetto, 'banana', ['b.txt']);
      expect(filetto.fake.names()).toEqual(['a.txt', 'b.txt']);
    });

    it('F-003/AC-48 取り込みの間も、標準出力には JSON-RPC のほかを出さない', async () => {
      const direct = [vi.spyOn(process.stdout, 'write'), vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'debug')];
      put('a.txt', 'apple');
      put('b.txt', 'banana');
      put('failed.txt', 'fail:error one');
      const filetto = await boot('mcp-stdio', SHORT_SCAN_MS);
      await ingestionOf(filetto).settled();
      expect(filetto.fake.names()).toEqual(['a.txt', 'b.txt', 'failed.txt']);
      // Nothing was requested yet
      expect(filetto.stdout()).toBe('');

      await initialize(filetto);
      await callTool(filetto, 2, 'delete_file', { path: 'a.txt' });
      expect(await pathsOf(filetto, 'apple')).toEqual([]);
      put('c.txt', 'cherry');
      await untilFound(filetto, 'cherry', ['c.txt']);
      await requestOverStdio(filetto, 3, 'tools/list', {});

      expect(messagesOf(filetto).map((message) => message['id'])).toEqual([1, 2, 3]);
      for (const spy of direct) expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('取り込むのは 1 つだけ', () => {
    it.each([
      ['http', 'mcp-stdio'],
      ['mcp-stdio', 'http'],
      ['http', 'http'],
      ['mcp-stdio', 'mcp-stdio'],
    ] as const)('F-003/AC-47 %s の後に %s を起動すると、先の方だけが取り込み、後の方の検索にも、増えた・変わった・消えた文書が反映される', async (first, second) => {
      put('a.txt', 'apple');
      const { leader, follower } = await bootPair([first, second], [SHORT_SCAN_MS, SHORT_SCAN_MS]);
      await untilFound(follower, 'apple', ['a.txt']);

      put('b.txt', 'banana');
      await untilFound(follower, 'banana', ['b.txt']);
      put('b.txt', 'blueberry', LATER);
      await untilFound(follower, 'blueberry', ['b.txt']);
      expect(await pathsOf(follower, 'banana')).toEqual([]);
      // Both list the same file with the same identifier
      const filesIn = async (filetto: Filetto): Promise<unknown> => (await search(filetto, 'blueberry')).hits.flatMap((hit) => hit.files);
      expect(await filesIn(follower)).toEqual(await filesIn(leader));

      fs.rmSync(path.join(sourceDir, 'a.txt'));
      await untilFound(follower, 'apple', []);
      expect(await pathsOf(leader, 'apple')).toEqual([]);

      await untilRounds(5);
      expect([roleOf(leader), roleOf(follower)]).toEqual(['leader', 'follower']);
      expect(leader.fake.names()).toEqual(['a.txt', 'b.txt', 'b.txt']);
      expect(follower.fake.names()).toEqual([]);
    });

    it('F-003/AC-47 同時に起動しても、取り込むのは 1 つだけ', async () => {
      await processOnce();
      put('a.txt', 'apple');

      const both = await Promise.all([boot('http', SHORT_SCAN_MS), boot('mcp-stdio', SHORT_SCAN_MS)]);

      expect(both.map(roleOf).sort()).toEqual(['follower', 'leader']);
      for (const filetto of both) await untilFound(filetto, 'apple', ['a.txt']);
      await untilRounds(5);
      expect(both.map(roleOf).sort()).toEqual(['follower', 'leader']);
      expect(both.flatMap((filetto) => filetto.fake.names())).toEqual(['a.txt']);
    });

    it('F-003/AC-47 follower は走査しない(follower の間隔だけを短くしても、新しいファイルは一覧に入らない)', async () => {
      put('a.txt', 'apple');
      const { leader, follower } = await bootPair(['http', 'mcp-stdio'], [LONG_SCAN_MS, SHORT_SCAN_MS]);
      await ingestionOf(leader).settled();

      put('b.txt', 'banana');
      await untilRounds(10);

      for (const filetto of [leader, follower]) expect(await search(filetto, 'banana')).toMatchObject({ pending: 0, unprocessed: [], hits: [] });
      expect(follower.fake.names()).toEqual([]);
    });
  });

  describe('引き継ぎ', () => {
    it.each([
      ['http', 'mcp-stdio'],
      ['mcp-stdio', 'http'],
    ] as const)('F-003/AC-47 leader(%s)を close() すると、follower(%s)が leader になり、続きから取り込む', async (first, second) => {
      put('a.txt', 'apple');
      put('b.txt', 'hold banana');
      const { leader, follower } = await bootPair([first, second], [SHORT_SCAN_MS, SHORT_SCAN_MS]);
      follower.fake.held.open();
      await vi.waitFor(() => expect(leader.fake.names()).toEqual(['a.txt', 'b.txt']), WAIT);
      expect(await search(follower, 'apple')).toMatchObject({ pending: 1, unprocessed: [{ path: 'b.txt', reason: 'pending' }] });
      expect(follower.fake.names()).toEqual([]);

      await leader.running.close();

      // The lease would last far longer than this wait
      await untilLeader(follower);
      await untilFound(follower, 'banana', ['b.txt']);
      put('c.txt', 'cherry');
      await untilFound(follower, 'cherry', ['c.txt']);
      expect(await pathsOf(follower, 'apple')).toEqual(['a.txt']);
      // The finished one is not extracted again
      expect(follower.fake.names()).toEqual(['b.txt', 'c.txt']);
    });

    it('F-003/AC-47 3 つのうち leader を close() すると、残りの 1 つだけが leader になる', async () => {
      const { leader, follower } = await bootPair(['http', 'mcp-stdio'], [SHORT_SCAN_MS, SHORT_SCAN_MS]);
      const rest = [follower, await boot('mcp-stdio', SHORT_SCAN_MS)];
      expect(rest.map(roleOf)).toEqual(['follower', 'follower']);

      await leader.running.close();
      put('a.txt', 'apple');

      for (const filetto of rest) await untilFound(filetto, 'apple', ['a.txt']);
      await untilRounds(5);
      expect(rest.map(roleOf).sort()).toEqual(['follower', 'leader']);
      expect(rest.flatMap((filetto) => filetto.fake.names())).toEqual(['a.txt']);
    });

    it('F-003/AC-47 follower を close() しても、leader は取り込みを続ける', async () => {
      const { leader, follower } = await bootPair(['http', 'mcp-stdio'], [SHORT_SCAN_MS, SHORT_SCAN_MS]);

      await follower.running.close();
      await untilRounds(5);
      put('a.txt', 'apple');

      await untilFound(leader, 'apple', ['a.txt']);
      expect(roleOf(leader)).toBe('leader');
    });

    it('F-003/AC-47 落ちた leader の行がまだ新しい間は引き継がず検索だけを行い、最後の更新から leaseMs が過ぎた後に引き継ぐ', async () => {
      const leaseMs = 2500;
      put('a.txt', 'apple');
      await processOnce();
      put('b.txt', 'banana');
      writeLease(Date.now());

      const filetto = await boot('http', SHORT_SCAN_MS, { leaseMs });
      expect(roleOf(filetto)).toBe('follower');
      // The last renewal of the other one
      const renewedAt = Date.now();
      writeLease(renewedAt);
      expect(await pathsOf(filetto, 'apple')).toEqual(['a.txt']);

      const becameLeaderAt = await vi.waitFor(() => {
        expect(roleOf(filetto)).toBe('leader');
        return Date.now();
      }, WAIT);
      expect(becameLeaderAt - renewedAt).toBeGreaterThanOrEqual(leaseMs);
      await untilFound(filetto, 'banana', ['b.txt']);
      expect(filetto.fake.names()).toEqual(['b.txt']);
      expect((filetto.fake.extracted[0]?.at ?? 0) - renewedAt).toBeGreaterThanOrEqual(leaseMs);
    });

    it.each([
      ['31 秒前', 31_000, 'leader'],
      ['15 秒前', 15_000, 'follower'],
    ] as const)('F-003/AC-47 時間の設定を省くと 30 秒。更新が%sの行が在るとき、起動の時点で判定が済んでいる', async (_label, age, role) => {
      await processOnce();
      put('a.txt', 'apple');
      writeLease(Date.now() - age);

      const filetto = await bootWith('mcp-stdio', { scanIntervalMs: SHORT_SCAN_MS });

      expect(roleOf(filetto)).toBe(role);
      if (role === 'leader') await untilFound(filetto, 'apple', ['a.txt']);
      else expect(filetto.fake.names()).toEqual([]);
    });
  });

  describe('follower の側での削除と移動', () => {
    it('F-003/AC-47 REST の削除と移動の応答の直後から、follower と leader の両方の検索に反映する', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'banana');
      const { leader, follower } = await bootPair(['mcp-stdio', 'http'], [LONG_SCAN_MS, LONG_SCAN_MS]);
      await ingestionOf(leader).settled();
      const { id } = (await search(leader, 'banana')).hits[0]?.files[0] ?? {};
      expect(id).toBeDefined();
      expect(await pathsOf(follower, 'apple')).toEqual(['a.txt']);

      await remove(follower, 'a.txt');
      for (const filetto of [follower, leader]) expect(await search(filetto, 'apple')).toMatchObject({ pending: 0, failed: 0, unprocessed: [], hits: [] });

      await move(follower, 'b.txt', 'moved.txt');
      for (const filetto of [follower, leader]) {
        const body = await search(filetto, 'banana');
        expect(body.pending).toBe(0);
        expect(body.hits.flatMap((hit) => hit.files)).toEqual([{ id, name: 'moved.txt', path: 'moved.txt' }]);
      }
    });

    it('F-003/AC-47 標準入出力の delete_file と move_file の応答の直後から、follower と leader の両方の検索に反映する', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'banana');
      const { leader, follower } = await bootPair(['http', 'mcp-stdio'], [LONG_SCAN_MS, LONG_SCAN_MS]);
      await ingestionOf(leader).settled();
      expect(await pathsOf(leader, 'apple')).toEqual(['a.txt']);
      await initialize(follower);

      await callTool(follower, 2, 'delete_file', { path: 'a.txt' });
      for (const filetto of [follower, leader]) expect(await pathsOf(filetto, 'apple')).toEqual([]);

      await callTool(follower, 3, 'move_file', { from: 'b.txt', to: 'moved.txt' });
      for (const filetto of [follower, leader]) expect(await pathsOf(filetto, 'banana')).toEqual(['moved.txt']);
    });

    it('F-003/AC-47 leader の走査の途中に follower で削除・移動しても、走査が終わった後に、消したファイルと古いパスは戻らない', async () => {
      // The processed copy keeps the content known: a path that comes back would be a hit at once
      put('copy.txt', 'apple');
      put('deleted.txt', 'apple');
      put('from.txt', 'banana');
      await processOnce();
      // The next scan has listed every file and has read the changed ones when it stops at z.txt
      put('a-new.txt', 'apple');
      put('deleted.txt', 'apple', LATER);
      put('from.txt', 'banana', LATER);
      put('z.txt', 'zebra');
      const reading = holdReading('z.txt');
      const { leader, follower } = await bootPair(['http', 'mcp-stdio'], [LONG_SCAN_MS, LONG_SCAN_MS]);
      await reading.reached;
      expect(await pathsOf(follower, 'apple')).toEqual(['copy.txt', 'deleted.txt']);

      await remove(follower, 'deleted.txt');
      await remove(follower, 'a-new.txt');
      await move(follower, 'from.txt', 'to.txt');
      for (const filetto of [follower, leader]) {
        expect(await pathsOf(filetto, 'apple')).toEqual(['copy.txt']);
        expect(await pathsOf(filetto, 'banana')).toEqual(['to.txt']);
      }

      reading.release();
      await ingestionOf(leader).settled();
      for (const filetto of [follower, leader]) {
        // The interrupted scan did finish
        expect(await pathsOf(filetto, 'zebra')).toEqual(['z.txt']);
        const after = await search(filetto, 'apple');
        expect(pathsIn(after)).toEqual(['copy.txt']);
        expect(after).toMatchObject({ pending: 0, failed: 0, unprocessed: [] });
        expect(await pathsOf(filetto, 'banana')).toEqual(['to.txt']);
      }
    });

    it('F-003/AC-47 leader の抽出の途中に follower で削除しても、候補にも unprocessed にも戻らない', async () => {
      put('a.txt', 'hold apple');
      put('b.txt', 'banana');
      const { leader, follower } = await bootPair(['http', 'mcp-stdio'], [LONG_SCAN_MS, LONG_SCAN_MS]);
      await vi.waitFor(() => expect(leader.fake.names()).toContain('a.txt'), WAIT);

      await remove(follower, 'a.txt');
      for (const filetto of [follower, leader]) expect(await search(filetto, 'apple')).toMatchObject({ pending: 1, unprocessed: [{ path: 'b.txt', reason: 'pending' }], hits: [] });

      leader.fake.held.open();
      await ingestionOf(leader).settled();
      for (const filetto of [follower, leader]) {
        expect(await search(filetto, 'apple')).toMatchObject({ pending: 0, failed: 0, unprocessed: [], hits: [] });
        expect(await pathsOf(filetto, 'banana')).toEqual(['b.txt']);
      }
    });
  });

  describe('GET /api/search の項目', () => {
    it('F-003/AC-47 mode・pending・failed・unprocessed は、follower でも leader と同じ', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'fail:timeout one');
      put('c.txt', 'fail:empty two');
      put('d.txt', 'hold apple');
      put('e.txt', 'apple in the queue');
      const { leader, follower } = await bootPair(['http', 'mcp-stdio'], [LONG_SCAN_MS, LONG_SCAN_MS]);
      await vi.waitFor(() => expect(leader.fake.names()).toContain('d.txt'), WAIT);

      const body = await search(follower, 'apple');
      expect(body).toMatchObject({ mode: 'text-only', pending: 2, failed: 2 });
      expect(body.unprocessed).toEqual([
        { path: 'b.txt', reason: 'timeout' },
        { path: 'c.txt', reason: 'empty' },
        { path: 'd.txt', reason: 'pending' },
        { path: 'e.txt', reason: 'pending' },
      ]);
      expect(pathsIn(body)).toEqual(['a.txt']);
      const { mode, pending, failed, unprocessed } = body;
      expect(await search(leader, 'apple')).toMatchObject({ mode, pending, failed, unprocessed });

      leader.fake.held.open();
      await ingestionOf(leader).settled();
      const done = await search(follower, 'apple');
      expect(done).toMatchObject({ mode: 'text-only', pending: 0, failed: 2 });
      expect(done.unprocessed.map((file) => file.path)).toEqual(['b.txt', 'c.txt']);
      expect(pathsIn(done)).toEqual(['a.txt', 'd.txt', 'e.txt']);
    });

    it('F-003/AC-47 モデルが準備できた follower の mode は hybrid で、leader が作った埋め込みで見つかる。引き継いだ後は自分で作る', async () => {
      put('a.txt', 'apple');
      put('b.txt', 'boat');
      const model: ModelFiles = { status: 'ready', directory: tempRoot, downloaded: [] };
      const { leader, follower } = await bootPair(['http', 'mcp-stdio'], [SHORT_SCAN_MS, SHORT_SCAN_MS], { model });
      await ingestionOf(leader).settled();

      await vi.waitFor(async () => expect((await search(follower, 'apple')).mode).toBe('hybrid'), WAIT);
      // No document has the word: only the embedding can find it
      expect(await pathsOf(follower, 'fruit')).toEqual(['a.txt']);

      // Also what comes and goes after the first search
      put('c.txt', 'cherry');
      await untilFound(follower, 'fruit', ['a.txt', 'c.txt']);
      fs.rmSync(path.join(sourceDir, 'a.txt'));
      await untilFound(follower, 'fruit', ['c.txt']);
      expect(leader.fake.embedded).toHaveLength(3);
      expect(follower.fake.embedded).toEqual([]);

      await leader.running.close();
      await untilLeader(follower);
      put('d.txt', 'apricot');
      await untilFound(follower, 'fruit', ['c.txt', 'd.txt']);
      expect(follower.fake.embedded).toHaveLength(1);
    });

    it('F-003/AC-47 自分のモデルが準備できていない follower は、leader が hybrid でも text-only で候補を返す', async () => {
      put('a.txt', 'apple');
      const leader = await boot('http', LONG_SCAN_MS, { model: { status: 'ready', directory: tempRoot, downloaded: [] } });
      await ingestionOf(leader).settled();
      const follower = await boot('mcp-stdio', LONG_SCAN_MS);
      expect(roleOf(follower)).toBe('follower');

      expect((await search(leader, 'apple')).mode).toBe('hybrid');
      const body = await search(follower, 'apple');
      expect(body.mode).toBe('text-only');
      expect(pathsIn(body)).toEqual(['a.txt']);
    });
  });
});
