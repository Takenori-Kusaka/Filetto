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
interface SearchBody extends Json {
  readonly hits: readonly (Json & { readonly files: readonly { readonly path: string }[] })[];
}

/** The word in the query decides the highest similarity. No document has these words. */
const SIMILARITY: Readonly<Record<string, number>> = { farword: 0.2, middleword: 0.35, nearword: 0.5 };

class Rig {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-search-match-')));
  private running: Running | undefined;

  async run(model: 'ready' | 'unavailable'): Promise<void> {
    const sourceDir = path.join(this.root, 'source');
    fs.mkdirSync(sourceDir);
    for (const [name, content] of [['both.txt', 'apple pie'], ['one.txt', 'apple half']] as const) {
      fs.writeFileSync(path.join(sourceDir, name), content);
      fs.utimesSync(path.join(sourceDir, name), OLD, OLD);
    }
    const stderr: string[] = [];
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: sourceDir,
        FILETTO_LORE_PATH: path.join(this.root, 'lore'),
        FILETTO_TRASH_PATH: path.join(this.root, 'trash'),
        FILETTO_DERIVED_PATH: path.join(this.root, 'derived'),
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
          ensureModelFiles: async () => (model === 'ready' ? { status: 'ready', directory: this.root, downloaded: [] } : { status: 'unavailable', message: 'no model in this test' }),
          openEmbedder: () => ({
            dimensions: 2,
            versions: { model: 'fake 1' },
            embedPassages: async (texts) => texts.map((text) => (text.includes('half') ? Float32Array.of(0.5, 0) : Float32Array.of(1, 0))),
            embedQuery: async (text) => Float32Array.of(Object.entries(SIMILARITY).find(([word]) => text.includes(word))?.[1] ?? 0.2, 0),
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
        },
      },
    });
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
    this.running = result.running;
    await result.running.ingestion?.settled();
  }

  async get(target: string): Promise<Response> {
    if (this.running === undefined) throw new Error('not started');
    return await this.running.handle(new Request(`http://localhost${target}`));
  }

  async search(query: Readonly<Record<string, string>>): Promise<SearchBody> {
    const response = await this.get(`/api/search?${new URLSearchParams(query).toString()}`);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return JSON.parse(text) as SearchBody;
  }

  async dispose(): Promise<void> {
    await this.running?.close().catch(() => undefined);
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const matchesIn = (body: SearchBody): Record<string, unknown> => Object.fromEntries(body.hits.map((hit) => [hit.files[0]?.path, hit['match']]));

/** The body as it must be without `include` */
function withoutMatch({ weak: _weak, ...body }: SearchBody): Json {
  return { ...body, hits: body.hits.map(({ match: _match, ...hit }) => hit) };
}

describe('GET /api/search の include=match', () => {
  const rigs: Rig[] = [];
  async function opened(model: 'ready' | 'unavailable'): Promise<Rig> {
    const rig = new Rig();
    rigs.push(rig);
    await rig.run(model);
    return rig;
  }

  afterAll(async () => {
    for (const rig of rigs) await rig.dispose();
  });

  describe('埋め込みを使えるとき', () => {
    let rig: Rig;
    beforeAll(async () => {
      rig = await opened('ready');
    });

    it('F-007/AC-10 付けると、結果ごとの match と、全体の weak が付く。言葉が一致するものが在れば、類似度が低くても返す', async () => {
      const body = await rig.search({ q: 'apple pie', include: 'match' });

      expect(body).toMatchObject({ mode: 'hybrid', weak: false });
      expect(matchesIn(body)).toEqual({ 'both.txt': 'words', 'one.txt': 'meaning' });
    });

    it.each(['apple pie', 'apple nearword', 'apple middleword', 'apple farword'])('F-007/AC-10 付けなければ weak も match も無く、ほかの項目は付けたときと同じ(%s)', async (q) => {
      const plain = await rig.search({ q });
      const included = await rig.search({ q, include: 'match' });

      expect(Object.keys(plain)).not.toContain('weak');
      for (const hit of plain.hits) expect(Object.keys(hit)).not.toContain('match');
      expect(typeof included['weak']).toBe('boolean');
      for (const hit of included.hits) expect(hit['match']).toMatch(/^(words|meaning)$/);
      expect(plain).toEqual(withoutMatch(included));
    });

    it('F-007/AC-12 一致する言葉が無く、最高値が 0.30 以上 0.40 未満のときだけ、weak が true', async () => {
      const middle = await rig.search({ q: 'apple middleword', include: 'match' });
      expect(middle['weak']).toBe(true);
      expect(matchesIn(middle)).toEqual({ 'both.txt': 'meaning', 'one.txt': 'meaning' });

      const near = await rig.search({ q: 'apple nearword', include: 'match' });
      expect(near['weak']).toBe(false);
      expect(matchesIn(near)).toEqual({ 'both.txt': 'meaning', 'one.txt': 'meaning' });
    });

    it('F-007/AC-11 一致する言葉が無く、最高値が 0.30 未満なら、include の有無に依らず 0 件で、weak は false', async () => {
      expect(await rig.search({ q: 'apple farword' })).toMatchObject({ mode: 'hybrid', hits: [] });
      expect(await rig.search({ q: 'apple farword', include: 'match' })).toMatchObject({ mode: 'hybrid', hits: [], weak: false });
    });

    it.each(['', 'words', 'weak', 'Match', 'match,match', 'true'])('F-007/AC-10 include が match 以外(%j)なら 400 invalid-request', async (include) => {
      const response = await rig.get(`/api/search?${new URLSearchParams({ q: 'apple', include }).toString()}`);

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'invalid-request', message: expect.any(String) as unknown } });
    });

    it('F-007/AC-10 OpenAPI の文書に、任意の引数 include と、必須でない weak・match が載る', async () => {
      const document = (await (await rig.get('/api/openapi.json')).json()) as {
        paths: Record<string, { get: { parameters: { name: string; required?: boolean }[] } }>;
        components: { schemas: Record<string, Schema> };
      };
      interface Schema {
        readonly $ref?: string;
        readonly type?: string;
        readonly enum?: readonly string[];
        readonly items?: Schema;
        readonly properties?: Readonly<Record<string, Schema>>;
        readonly required?: readonly string[];
      }
      const resolved = (schema: Schema | undefined): Schema | undefined => (schema?.$ref === undefined ? schema : document.components.schemas[schema.$ref.split('/').at(-1) ?? '']);

      const include = document.paths['/api/search']?.get.parameters.find((parameter) => parameter.name === 'include');
      expect(include).toBeDefined();
      expect(include?.required ?? false).toBe(false);

      const result = document.components.schemas['SearchResult'];
      expect(result?.properties?.['weak']).toMatchObject({ type: 'boolean' });
      expect(result?.required).not.toContain('weak');
      const hit = resolved(resolved(result?.properties?.['hits'])?.items);
      expect([...(resolved(hit?.properties?.['match'])?.enum ?? [])].sort()).toEqual(['meaning', 'words']);
      expect(hit?.required).not.toContain('match');
    });
  });

  describe('埋め込みを使えないとき', () => {
    let rig: Rig;
    beforeAll(async () => {
      rig = await opened('unavailable');
    });

    it('F-007/AC-13 言葉のどれかを含むものだけを返し、類似度で判定しない(weak は false)。match は付く', async () => {
      for (const q of ['apple farword', 'apple middleword']) {
        const body = await rig.search({ q, include: 'match' });
        expect(body, q).toMatchObject({ mode: 'text-only', weak: false });
        expect(matchesIn(body), q).toEqual({ 'both.txt': 'meaning', 'one.txt': 'meaning' });
      }
      expect(matchesIn(await rig.search({ q: 'apple pie', include: 'match' }))).toEqual({ 'both.txt': 'words', 'one.txt': 'meaning' });
      expect(matchesIn(await rig.search({ q: 'pie farword', include: 'match' }))).toEqual({ 'both.txt': 'meaning' });
      expect(await rig.search({ q: 'farword', include: 'match' })).toMatchObject({ weak: false, hits: [] });
    });
  });
});
