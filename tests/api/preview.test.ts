// プレビューと縮小表示の経路(GET /api/documents/{id}/preview・/thumbnail)と、原本のいまの内容のハッシュ(F-006 基準 19・20・22)。
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/index.js';
import { DocumentError, openDocuments } from '../../src/documents/index.js';
import type { DocumentContent, Documents } from '../../src/documents/index.js';
import { PreviewError } from '../../src/preview/index.js';
import type { PreviewInput, Previews } from '../../src/preview/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

const sha256 = (content: string): string => createHash('sha256').update(content).digest('hex');
const CONTENT = 'the original';
/** UTF-8 として読むと壊れるバイト列 */
const RESULT = { pdf: Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80]), thumbnail: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xfe]) };
const ROUTES = [
  ['preview', 'pdf', 'application/pdf'],
  ['thumbnail', 'thumbnail', 'image/png'],
] as const;

describe('プレビューと縮小表示', () => {
  let root: string;
  let source: SourceRoot;
  let reads: { id: string; revision: string | undefined }[];
  let requests: { method: 'pdf' | 'thumbnail'; input: PreviewInput }[];

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-preview-api-')));
    source = await openSourceRoot(root);
    reads = [];
    requests = [];
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** 識別子が known の 1 件だけを持つ。版は、内容のハッシュ */
  function fakeDocuments(): Documents {
    const unused = (): never => {
      throw new Error('only readContent is expected');
    };
    return {
      search: unused,
      readText: unused,
      view: unused,
      readContent: async (id: string, options: { readonly revision?: string } = {}): Promise<DocumentContent> => {
        const { revision } = options;
        reads.push({ id, revision });
        if (id !== 'known') throw new DocumentError('not-found', 'missing');
        if (revision !== undefined && revision !== sha256(CONTENT)) throw new DocumentError('changed', 'changed');
        return { id, name: '報告.docx', path: '資料/報告.docx', size: CONTENT.length, open: async () => Readable.from([Buffer.from(CONTENT)]), contentHash: async () => sha256(CONTENT) };
      },
    };
  }

  function fakePreviews(error?: Error): Previews {
    const answer = (method: 'pdf' | 'thumbnail') => async (input: PreviewInput): Promise<Uint8Array> => {
      requests.push({ method, input });
      if (error !== undefined) throw error;
      return RESULT[method];
    };
    return { pdf: answer('pdf'), thumbnail: answer('thumbnail') };
  }

  const get = async (app: ReturnType<typeof createApp>, target: string): Promise<Response> => await app.request(target, { headers: { host: '127.0.0.1:8787' } });

  async function errorOf(response: Response, status: number): Promise<{ code: string; message: string; reason?: string }> {
    const body = await response.text();
    expect(response.status, body).toBe(status);
    return (JSON.parse(body) as { error: { code: string; message: string; reason?: string } }).error;
  }

  it.each(ROUTES)('(F-006 基準 19・22) %s は、原本の名前・いまの内容のハッシュ・内容を渡して作った結果を、そのまま返す', async (route, method, type) => {
    const app = createApp({ source, documents: fakeDocuments(), previews: fakePreviews() });

    const response = await get(app, `/api/documents/known/${route}?revision=${sha256(CONTENT)}`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(type);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(RESULT[method]);
    expect(reads).toEqual([{ id: 'known', revision: sha256(CONTENT) }]);
    expect(requests).toHaveLength(1);
    const [request] = requests as [(typeof requests)[number]];
    expect(request).toMatchObject({ method, input: { name: '報告.docx', contentHash: sha256(CONTENT) } });
    expect(Buffer.concat(await (await request.input.open()).toArray()).toString()).toBe(CONTENT);

    expect((await get(app, `/api/documents/known/${route}`)).status).toBe(200);
  });

  it.each(ROUTES)('(F-006 基準 19・22) %s は、ファイルが無ければ 404、版が違えば 409(changed)を返し、結果を作らない', async (route) => {
    const app = createApp({ source, documents: fakeDocuments(), previews: fakePreviews() });

    expect((await errorOf(await get(app, `/api/documents/other/${route}`), 404)).code).toBe('not-found');
    expect((await errorOf(await get(app, `/api/documents/known/${route}?revision=older`), 409)).code).toBe('changed');

    expect(reads).toEqual([
      { id: 'other', revision: undefined },
      { id: 'known', revision: 'older' },
    ]);
    expect(requests).toEqual([]);
  });

  it.each(ROUTES)('(F-006 基準 20) %s を作れなければ、409(no-preview)と理由を返す。作る部品が無いときの理由は unavailable', async (route) => {
    for (const reason of ['unsupported', 'unavailable', 'failed', 'timeout'] as const) {
      // 引数の並びは約束に無いので、理由だけを持つ誤りを作る。
      const error = Object.assign(Object.create(PreviewError.prototype) as PreviewError, { message: 'for the test', reason });
      const app = createApp({ source, documents: fakeDocuments(), previews: fakePreviews(error) });
      expect(await errorOf(await get(app, `/api/documents/known/${route}`), 409)).toMatchObject({ code: 'no-preview', reason });
    }

    const without = createApp({ source, documents: fakeDocuments() });
    expect(await errorOf(await get(without, `/api/documents/known/${route}`), 409)).toMatchObject({ code: 'no-preview', reason: 'unavailable' });
  });

  it.each(ROUTES)('(F-006 基準 20) 文書の部品が無ければ、%s は 503(search-unavailable)', async (route) => {
    const app = createApp({ source, previews: fakePreviews() });

    expect((await errorOf(await get(app, `/api/documents/known/${route}`), 503)).code).toBe('search-unavailable');
  });

  it('(F-006 基準 19・22) OpenAPI の文書に、2 つの経路と応答の種類が在る', async () => {
    const response = await get(createApp({ source }), '/api/openapi.json');
    const { paths } = (await response.json()) as { paths: Record<string, unknown> };

    for (const [route, , type] of ROUTES) {
      expect(paths[`/api/documents/{id}/${route}`]).toMatchObject({ get: { responses: { 200: { content: { [type]: expect.anything() } } } } });
    }
  });

  it('(F-006 基準 22) readContent の contentHash は、走査の後に書き換えられた原本でも、いまの内容の SHA-256 を返す', async () => {
    const file = path.join(root, 'a.docx');
    fs.writeFileSync(file, 'before');
    const { size, modifiedAt } = await source.stat('a.docx');
    // 走査で見つけたときの記録。この後の書き換えは、まだ知らない。
    const scanned = { path: 'a.docx', size, modifiedAt, contentHash: sha256('before') };
    const documents = openDocuments({
      ingestion: { document: () => ({ file: scanned }) } as never,
      source,
      fileKeys: { pathOf: (id: string) => (id === 'known' ? 'a.docx' : undefined), assign: () => 'known' } as never,
      unprocessedLimit: 10,
      textLimit: 10,
      messages: {} as never,
    });
    expect(await (await documents.readContent('known')).contentHash()).toBe(sha256('before'));

    // 大きさは同じで、更新時刻だけが違う。
    fs.writeFileSync(file, 'after!');
    fs.utimesSync(file, new Date('2026-01-02T03:04:05.000Z'), new Date('2026-01-02T03:04:05.000Z'));

    expect(await (await documents.readContent('known')).contentHash()).toBe(sha256('after!'));
  });
});
