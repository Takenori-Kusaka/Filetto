import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelFiles } from '../../src/embed/index.js';
import type { ExtractionResult } from '../../src/extract/index.js';
import type { IngestionParts } from '../../src/ingest/index.js';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** Modification time of files that were finished long before the scan */
const OLD = new Date('2026-01-02T03:04:05.000Z');
/** Upper limit of every wait. Reached only when the test fails */
const WAIT = { timeout: 8000, interval: 10 };
/** No second scan happens while a test runs */
const LONG_SCAN_MS = 3_600_000;
const NO_MODEL: ModelFiles = { status: 'unavailable', message: 'no model in this test' };

type Json = Record<string, unknown>;

interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

describe('検索の応答の preparing(REST と MCP)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let running: Running | undefined;
  /** The scan starts after the model is prepared, so this holds the first scan */
  let model: Gate;
  /** Holds the extraction of the documents whose content starts with 'hold' */
  let held: Gate;

  function put(name: string, content: string): void {
    const target = path.join(sourceDir, name);
    fs.writeFileSync(target, content);
    fs.utimesSync(target, OLD, OLD);
  }

  async function boot(overrides: IngestionParts = {}): Promise<Running> {
    const stderr: string[] = [];
    const parts: IngestionParts = {
      openExtractor: () => ({
        versions: { extractor: 'fake 1' },
        extract: async ({ name, content }): Promise<ExtractionResult> => {
          const text = name.endsWith('.png') ? 'ocr' : Buffer.from(content).toString('utf8');
          if (text.startsWith('hold')) await held.opened;
          return { status: 'ok', segments: [{ text, position: null }], usedOcr: false, durationMs: 1 };
        },
        close: async () => undefined,
      }),
      ensureModelFiles: async () => {
        await model.opened;
        return NO_MODEL;
      },
      openTokenizer: async () => ({ versions: { tokenizer: 'words 1' }, tokens: (text) => text.split(/\s+/).filter((word) => word !== '') }),
      ...overrides,
    };
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: sourceDir,
        FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
        FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
        FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
      },
      stderr: { write: (text: string) => stderr.push(text) },
      listen: false,
      ingestion: { parts, scanIntervalMs: LONG_SCAN_MS },
    });
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
    running = result.running;
    return running;
  }

  async function json(response: Response): Promise<Json> {
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return JSON.parse(text) as Json;
  }

  /** The body of GET /api/search, which the tool of MCP must return too */
  async function search(target: Running, query: string): Promise<Json> {
    const body = await json(await target.handle(new Request(`http://localhost/api/search?q=${encodeURIComponent(query)}`)));
    const message = await json(
      await target.handle(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_documents', arguments: { query } } }),
        }),
      ),
    );
    expect((message['result'] as Json)['structuredContent']).toEqual(body);
    return body;
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-search-preparing-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(sourceDir);
    running = undefined;
    model = gate();
    held = gate();
  });

  afterEach(async () => {
    model.open();
    held.open();
    await running?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('DF-001 最初の走査の前は preparing が true で、在る文書は候補にも未処理にも出ない。走査の後は、処理待ちが残っていても false', async () => {
    put('a.txt', 'apple');
    put('b.txt', 'hold apple');
    const target = await boot();

    // The whole body: nothing but `preparing` is added
    expect(await search(target, 'apple')).toEqual({ mode: 'text-only', preparing: true, pending: 0, failed: 0, unprocessed: [], hits: [] });

    model.open();
    await vi.waitFor(async () => {
      expect(await search(target, 'apple')).toMatchObject({
        preparing: false,
        pending: 1,
        unprocessed: [{ path: 'b.txt', reason: 'pending' }],
        hits: [{ files: [{ path: 'a.txt' }] }],
      });
    }, WAIT);

    held.open();
    await target.ingestion?.settled();
    expect(await search(target, 'apple')).toMatchObject({ preparing: false, pending: 0, unprocessed: [] });
  });

  it('DF-001 取り込みを始められなかったときも、検索は 200 で、preparing は true のまま', async () => {
    put('a.txt', 'apple');
    model.open();
    const target = await boot({
      openExtractor: () => {
        throw new Error('the extractor cannot start');
      },
    });
    await target.ingestion?.settled();

    expect(await search(target, 'apple')).toMatchObject({ preparing: true, pending: 0, hits: [] });
  });

  it('DF-001 OpenAPI の文書の SearchResult に、必ず在る真偽値として preparing が在る', async () => {
    model.open();
    const target = await boot();

    const document = await json(await target.handle(new Request('http://localhost/api/openapi.json')));

    const { SearchResult } = (document['components'] as { schemas: Record<string, { properties: Json; required: string[] }> }).schemas;
    expect(SearchResult?.properties['preparing']).toMatchObject({ type: 'boolean' });
    expect(SearchResult?.required).toContain('preparing');
  });
});
