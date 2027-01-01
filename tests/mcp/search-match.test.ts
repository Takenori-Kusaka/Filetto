import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

// Every start opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Modification time of files that were finished long before the scan */
const OLD = new Date('2026-01-02T03:04:05.000Z');
const HOUR = 3_600_000;

type Json = Record<string, unknown>;
interface RpcMessage {
  readonly result?: Json;
  readonly error?: Json;
}

/** The word in the query decides the highest similarity. No document has these words. */
const SIMILARITY: Readonly<Record<string, number>> = { farword: 0.2, middleword: 0.35, nearword: 0.5 };

describe('MCP の search_documents の include', () => {
  let root: string;
  let running: Running | undefined;
  /** Every text that was given to the tokenizer or to the embedder as a query */
  const searched: string[] = [];

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-mcp-match-')));
    const sourceDir = path.join(root, 'source');
    fs.mkdirSync(sourceDir);
    for (const [name, content] of [['both.txt', 'apple pie'], ['one.txt', 'apple half']] as const) {
      fs.writeFileSync(path.join(sourceDir, name), content);
      fs.utimesSync(path.join(sourceDir, name), OLD, OLD);
    }
    const stderr: string[] = [];
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: sourceDir,
        FILETTO_LORE_PATH: path.join(root, 'lore'),
        FILETTO_TRASH_PATH: path.join(root, 'trash'),
        FILETTO_DERIVED_PATH: path.join(root, 'derived'),
      },
      stderr: { write: (text: string) => stderr.push(text) },
      listen: false,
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
            embedPassages: async (texts) => texts.map((text) => (text.includes('half') ? Float32Array.of(0.5, 0) : Float32Array.of(1, 0))),
            embedQuery: async (text) => {
              searched.push(text);
              return Float32Array.of(Object.entries(SIMILARITY).find(([word]) => text.includes(word))?.[1] ?? 0.2, 0);
            },
            close: async () => undefined,
          }),
          openTokenizer: async () => ({
            versions: { tokenizer: 'words 1' },
            tokens: (text) => {
              searched.push(text);
              return text
                .toLowerCase()
                .split(/[^\p{L}\p{N}]+/u)
                .filter((word) => word !== '');
            },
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

  async function send(request: Request): Promise<Json> {
    if (running === undefined) throw new Error('not started');
    const response = await running.handle(request);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return JSON.parse(text) as Json;
  }

  const rpc = async (method: string, params: Json): Promise<RpcMessage> =>
    await send(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
    );

  /** A call that must succeed. Returns its structuredContent, which `content` must repeat as one JSON text */
  async function search(args: Json): Promise<Json> {
    const { result } = await rpc('tools/call', { name: 'search_documents', arguments: args });
    expect(result?.['isError'] ?? false, JSON.stringify(result)).toBe(false);
    const content = result?.['content'] as readonly { readonly text: string }[];
    expect(JSON.parse(content[0]?.text ?? '')).toEqual(result?.['structuredContent']);
    return result?.['structuredContent'] as Json;
  }

  const rest = async (query: Readonly<Record<string, string>>): Promise<Json> => await send(new Request(`http://localhost/api/search?${new URLSearchParams(query).toString()}`));

  it.each([
    ['apple pie', { weak: false, hits: [{ match: 'words' }, { match: 'meaning' }] }],
    ['apple nearword', { weak: false, hits: [{ match: 'meaning' }, { match: 'meaning' }] }],
    ['apple middleword', { weak: true, hits: [{ match: 'meaning' }, { match: 'meaning' }] }],
    ['apple farword', { weak: false, hits: [] }],
  ] as const)("F-007/AC-10 F-007/AC-11 F-007/AC-12 include: ['match'] を付けると、REST の include=match と同じ本文を返す(%s)", async (query, expected) => {
    const body = await search({ query, include: ['match'] });

    expect(body).toMatchObject(expected);
    expect(body).toEqual(await rest({ q: query, include: 'match' }));
  });

  it.each(['apple pie', 'apple middleword', 'apple farword'])('F-007/AC-10 F-007/AC-11 include が無ければ、weak も match も無く、REST の include の無い本文と同じ(%s)', async (query) => {
    const body = await search({ query });

    expect(Object.keys(body)).not.toContain('weak');
    const hits = body['hits'] as readonly Json[];
    expect(hits).toHaveLength(query.includes('farword') ? 0 : 2);
    for (const hit of hits) expect(Object.keys(hit)).not.toContain('match');
    expect(body).toEqual(await rest({ q: query }));
  });

  it('F-007/AC-10 include が定義に合わなければ、ほかの不正な引数と同じく誤りになり、検索は行わない', async () => {
    // The kind of the answer to an argument that was already refused before
    const kindOf = ({ result, error }: RpcMessage): Json => ({ error: error?.['code'], isError: result?.['isError'] });
    const refused = async (args: Json): Promise<Json> => kindOf(await rpc('tools/call', { name: 'search_documents', arguments: { query: 'refusedword', ...args } }));
    const reference = await refused({ limit: 'ten' });
    expect(reference['error'] !== undefined || reference['isError'] === true).toBe(true);

    for (const include of [['words'], ['match', 'other'], ['Match'], [1], 'match', { match: true }]) expect(await refused({ include }), JSON.stringify(include)).toEqual(reference);

    expect(searched.filter((text) => text.includes('refusedword'))).toEqual([]);
    // The control: an accepted search does reach them
    await search({ query: 'controlword', include: ['match'] });
    expect(searched.some((text) => text.includes('controlword'))).toBe(true);
  });

  it('F-007/AC-10 tools/list の定義に、任意の配列の引数 include が載る', async () => {
    const { result } = await rpc('tools/list', {});
    const tools = result?.['tools'] as readonly { readonly name: string; readonly inputSchema: { readonly properties: Json; readonly required?: readonly string[] } }[];
    const schema = tools.find((tool) => tool.name === 'search_documents')?.inputSchema;

    expect(schema?.properties['include']).toMatchObject({ type: 'array' });
    expect(schema?.required).toEqual(['query']);
  });
});
