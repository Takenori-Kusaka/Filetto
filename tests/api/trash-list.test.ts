import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import type { Retention } from '../../src/config/retention.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { openTrash } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

const LOCAL_HOST = '127.0.0.1:8787';
const OPENAPI = '/api/openapi.json';
const TRASH_LIST = '/api/trash';
const T0 = Date.parse('2026-01-02T03:04:05.678Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const DAYS_30: Retention = { kind: 'days', days: 30 };
const UNLIMITED: Retention = { kind: 'unlimited' };
const ITEM_KEYS = ['deletedAt', 'id', 'originalPath', 'remainingDays', 'size'];
const TOP_KEYS = ['items', 'retention', 'retentionDays'];
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const NOTICE_WORDS = ['notif', 'subscribe', 'webhook', 'event', 'stream', 'push', 'mail', 'alert', 'remind'];

type Json = Record<string, unknown>;

interface RequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly host?: string;
}

interface ListedItem {
  readonly id: string;
  readonly originalPath: string;
  readonly deletedAt: string;
  readonly size: number;
  readonly remainingDays: number | null;
}

interface ListBody {
  readonly retention: unknown;
  readonly retentionDays: unknown;
  readonly items: ListedItem[];
}

async function send(app: Hono, target: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  headers['host'] = options.host ?? LOCAL_HOST;
  return await app.request(target, { method: options.method ?? 'GET', headers });
}

function filesUrl(relativePath: string): string {
  return `/api/files?path=${encodeURIComponent(relativePath)}`;
}

/** The response must be an error of the promised shape. */
async function expectError(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  const body = JSON.parse(await response.text()) as { error?: { code?: unknown; message?: unknown } };
  expect(typeof body.error).toBe('object');
  expect(body.error).not.toBeNull();
  expect(body.error?.code).toBe(code);
  expect(typeof body.error?.message).toBe('string');
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Follows `$ref` (only `#/...` pointers inside the document) until a plain object is reached. */
function deref(document: Json, value: unknown): Json {
  let current: unknown = value;
  for (let depth = 0; depth < 20; depth += 1) {
    expect(isObject(current)).toBe(true);
    const ref = (current as Json)['$ref'];
    if (typeof ref !== 'string') {
      return current as Json;
    }
    expect(ref.startsWith('#/')).toBe(true);
    let target: unknown = document;
    for (const segment of ref.slice(2).split('/')) {
      expect(isObject(target)).toBe(true);
      target = (target as Json)[segment.replace(/~1/g, '/').replace(/~0/g, '~')];
    }
    current = target;
  }
  throw new Error('the $ref chain is too deep');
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
        lines.push(`file ${relative} ${createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')}`);
      }
    }
  }
  walk(root, '');
  return lines.sort();
}

describe('ゴミ箱の一覧の REST API(GET /api/trash)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledger: Ledger;
  let trash: Trash;
  let source: Awaited<ReturnType<typeof openSourceRoot>>;
  /** The one clock of the test: the time of a deletion (openTrash) and the current time (createApp). */
  let nowMs: number;

  const clock = (): Date => new Date(nowMs);

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-trash-list-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
    fs.mkdirSync(trashDir);
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), 'content of docs/a.txt\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'guide.md'), '# guide\n');

    nowMs = T0;
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    source = await openSourceRoot(sourceDir);
    trash = await openTrash({ source, trashPath: trashDir, ledger, clock });
  });

  afterEach(() => {
    try {
      ledger.close();
    } catch {
      // cleanup only
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function makeApp(retention: Retention, extra: Json = {}): Hono {
    return createApp({ source, trash, retention, clock, ...extra });
  }

  /** Deletes a file through the API at the current time of the clock and returns the `id`. */
  async function deleteFile(app: Hono, relativePath: string): Promise<string> {
    const response = await send(app, filesUrl(relativePath), { method: 'DELETE' });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(typeof body['id']).toBe('string');
    return body['id'] as string;
  }

  async function getList(app: Hono, target: string = TRASH_LIST): Promise<ListBody> {
    const response = await send(app, target);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(isObject(body)).toBe(true);
    expect(Array.isArray((body as Json)['items'])).toBe(true);
    return body as unknown as ListBody;
  }

  /** `remainingDays` of the only item, `elapsedMs` after its deletion. */
  async function remainingAfter(retention: Retention, elapsedMs: number): Promise<number | null> {
    const app = makeApp(retention);
    await deleteFile(app, 'docs/a.txt');
    nowMs = T0 + elapsedMs;
    const body = await getList(app);
    expect(body.items).toHaveLength(1);
    return (body.items[0] as ListedItem).remainingDays;
  }

  async function openApiDocument(app: Hono): Promise<Json> {
    const response = await send(app, OPENAPI);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(isObject(body)).toBe(true);
    return body as Json;
  }

  describe('[1] 一覧の形', () => {
    it('F-001/AC-11 GET /api/trash は 200 で、retention は "days"、retentionDays は 30', async () => {
      const app = makeApp(DAYS_30);
      await deleteFile(app, 'docs/a.txt');

      const body = await getList(app);

      expect(body.retention).toBe('days');
      expect(body.retentionDays).toBe(30);
    });

    it('F-001/AC-11 items は削除の古い順で、各項目は trash.list() の同じ項目と同じ id・originalPath・deletedAt・size と、remainingDays を持つ', async () => {
      const app = makeApp(DAYS_30);
      const first = await deleteFile(app, 'docs/guide.md');
      nowMs = T0 + HOUR;
      const second = await deleteFile(app, 'readme.txt');
      nowMs = T0 + 2 * HOUR;
      const third = await deleteFile(app, 'docs/a.txt');

      const body = await getList(app);

      expect(body.items.map((item) => item.id)).toEqual([first, second, third]);
      expect(body.items.map((item) => item.originalPath)).toEqual(['docs/guide.md', 'readme.txt', 'docs/a.txt']);
      expect(body.items.map((item) => item.deletedAt)).toEqual([
        new Date(T0).toISOString(),
        new Date(T0 + HOUR).toISOString(),
        new Date(T0 + 2 * HOUR).toISOString(),
      ]);
      const listed = await trash.list();
      expect(listed).toHaveLength(3);
      for (const item of body.items) {
        const same = listed.find((candidate) => candidate.id === item.id);
        expect(same).toBeDefined();
        expect({ id: item.id, originalPath: item.originalPath, deletedAt: item.deletedAt, size: item.size }).toEqual(same);
        expect(Number.isInteger(item.remainingDays)).toBe(true);
        expect(item.remainingDays).toBeGreaterThanOrEqual(0);
      }
    });
  });

  describe('[2] 残日数は日の単位で切り上げる', () => {
    it.each([
      ['削除の直後(同じ時刻)', 0, 30],
      ['削除から 1 分後', MINUTE, 30],
      ['ちょうど 24 時間後', DAY, 29],
      ['24 時間と 1 分後', DAY + MINUTE, 29],
      ['29 日と 23 時間後', 29 * DAY + 23 * HOUR, 1],
      ['29 日と 23 時間 59 分後', 29 * DAY + 23 * HOUR + 59 * MINUTE, 1],
    ])('F-001/AC-11 保持期間 30 日で、%s の remainingDays は期待の値', async (_label, elapsedMs, expected) => {
      expect(await remainingAfter(DAYS_30, elapsedMs)).toBe(expected);
    });
  });

  describe('[3] 期限ちょうどと、期限を過ぎた項目', () => {
    it.each([
      ['期限ちょうど(30 日後)', 30 * DAY],
      ['31 日後', 31 * DAY],
      ['100 日後', 100 * DAY],
    ])('F-001/AC-11 保持期間 30 日で、%s の remainingDays は 0(負の値にならない)', async (_label, elapsedMs) => {
      expect(await remainingAfter(DAYS_30, elapsedMs)).toBe(0);
    });
  });

  describe('[4] 保持期間が違えば残日数も違う', () => {
    it.each([
      [7, '削除の直後', 0, 7],
      [1, '削除の直後', 0, 1],
      [1, '12 時間後', 12 * HOUR, 1],
    ])('F-001/AC-11 保持期間 %i 日で、%s の remainingDays は期待の値', async (days, _label, elapsedMs, expected) => {
      const retention: Retention = { kind: 'days', days };
      const app = makeApp(retention);
      await deleteFile(app, 'docs/a.txt');
      nowMs = T0 + elapsedMs;

      const body = await getList(app);

      expect(body.retention).toBe('days');
      expect(body.retentionDays).toBe(days);
      expect(body.items.map((item) => item.remainingDays)).toEqual([expected]);
    });
  });

  describe('[5] 項目ごとに計算する', () => {
    it('F-001/AC-11 違う時刻に削除した 3 つの項目が、それぞれの残日数を持つ', async () => {
      const app = makeApp(DAYS_30);
      await deleteFile(app, 'readme.txt');
      nowMs = T0 + 10 * DAY;
      await deleteFile(app, 'docs/a.txt');
      nowMs = T0 + 25 * DAY + 12 * HOUR;
      await deleteFile(app, 'docs/guide.md');
      nowMs = T0 + 26 * DAY;

      const body = await getList(app);

      expect(body.items.map((item) => [item.originalPath, item.remainingDays])).toEqual([
        ['readme.txt', 4],
        ['docs/a.txt', 14],
        ['docs/guide.md', 30],
      ]);
    });
  });

  describe('[6] 無期限', () => {
    it('F-001/AC-32 retention が unlimited のとき、retention は "unlimited"、retentionDays は null、すべての項目の remainingDays は null', async () => {
      const app = makeApp(UNLIMITED);
      await deleteFile(app, 'readme.txt');
      nowMs = T0 + 3 * DAY;
      await deleteFile(app, 'docs/a.txt');

      const body = await getList(app);

      expect(body.retention).toBe('unlimited');
      expect(body.retentionDays).toBeNull();
      expect(body.items).toHaveLength(2);
      for (const item of body.items) {
        expect(Object.keys(item)).toContain('remainingDays');
        expect(item.remainingDays).toBeNull();
      }
    });

    it('F-001/AC-32 無期限のとき、100 年後でも retentionDays と remainingDays は null のまま', async () => {
      const app = makeApp(UNLIMITED);
      await deleteFile(app, 'readme.txt');
      await deleteFile(app, 'docs/a.txt');
      nowMs = T0 + 100 * 365 * DAY;

      const body = await getList(app);

      expect(body.retention).toBe('unlimited');
      expect(body.retentionDays).toBeNull();
      expect(body.items.map((item) => item.originalPath).sort()).toEqual(['docs/a.txt', 'readme.txt']);
      expect(body.items.map((item) => item.remainingDays)).toEqual([null, null]);
    });
  });

  describe('[7] 空のゴミ箱', () => {
    it('F-001/AC-11 ゴミ箱が空のとき、200 で items は空の配列、retention と retentionDays は返る', async () => {
      const body = await getList(makeApp(DAYS_30));

      expect(body).toEqual({ retention: 'days', retentionDays: 30, items: [] });
    });

    it('F-001/AC-11 無期限でゴミ箱が空のとき、200 で items は空の配列、retention は "unlimited"、retentionDays は null', async () => {
      const body = await getList(makeApp(UNLIMITED));

      expect(body).toEqual({ retention: 'unlimited', retentionDays: null, items: [] });
    });
  });

  describe('[8] 復元と削除のし直し', () => {
    it('F-001/AC-11 復元した項目は一覧から消える', async () => {
      const app = makeApp(DAYS_30);
      const kept = await deleteFile(app, 'readme.txt');
      const restored = await deleteFile(app, 'docs/a.txt');

      const response = await send(app, `/api/trash/${encodeURIComponent(restored)}/restore`, { method: 'POST' });
      expect(response.status).toBe(200);

      const body = await getList(app);
      expect(body.items.map((item) => item.id)).toEqual([kept]);
      expect(body.items.map((item) => item.originalPath)).toEqual(['readme.txt']);
    });

    it('F-001/AC-11 復元してから削除し直すと、新しい項目(削除し直した時刻と、その時刻からの残日数)として現れる', async () => {
      const app = makeApp(DAYS_30);
      const firstId = await deleteFile(app, 'docs/a.txt');
      nowMs = T0 + 5 * DAY;
      expect((await send(app, `/api/trash/${encodeURIComponent(firstId)}/restore`, { method: 'POST' })).status).toBe(200);
      expect((await getList(app)).items).toEqual([]);

      const secondId = await deleteFile(app, 'docs/a.txt');
      const body = await getList(app);

      expect(body.items).toHaveLength(1);
      const item = body.items[0] as ListedItem;
      expect(item.id).toBe(secondId);
      expect(item.originalPath).toBe('docs/a.txt');
      expect(item.deletedAt).toBe(new Date(T0 + 5 * DAY).toISOString());
      expect(item.remainingDays).toBe(30);
    });
  });

  describe('[9] trash か retention を渡さない', () => {
    it('Task-7 deps.trash を渡さないとき、GET /api/trash は 503(trash-unavailable)', async () => {
      const app = createApp({ source, retention: DAYS_30, clock });

      await expectError(await send(app, TRASH_LIST), 503, 'trash-unavailable');
    });

    it('Task-7 deps.retention を渡さないとき、GET /api/trash は 503(trash-unavailable)', async () => {
      const app = createApp({ source, trash, clock });
      await deleteFile(app, 'docs/a.txt');

      await expectError(await send(app, TRASH_LIST), 503, 'trash-unavailable');
    });
  });

  describe('[10] Host と Origin の検査', () => {
    it('Task-7 Host が evil.example の GET /api/trash は 403(forbidden-host)', async () => {
      const app = makeApp(DAYS_30);

      await expectError(await send(app, TRASH_LIST, { host: 'evil.example' }), 403, 'forbidden-host');
    });

    it('Task-7 Origin が https://evil.example の GET /api/trash は 403(forbidden-origin)', async () => {
      const app = makeApp(DAYS_30);

      const response = await send(app, TRASH_LIST, { headers: { origin: 'https://evil.example' } });

      await expectError(response, 403, 'forbidden-origin');
    });

    it('Task-7 許可された Origin(http://localhost:5173)からの GET /api/trash は 200 で、Access-Control-Allow-Origin が付く', async () => {
      const app = makeApp(DAYS_30);

      const response = await send(app, TRASH_LIST, { headers: { origin: 'http://localhost:5173' } });

      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin') ?? '').not.toBe('');
    });
  });

  describe('[11] OpenAPI とベースパス', () => {
    it("Task-7 OpenAPI の文書の paths['/api/trash'] に get があり、responses に 200・503 がある", async () => {
      const document = await openApiDocument(makeApp(DAYS_30));

      expect(isObject(document['paths'])).toBe(true);
      expect(Object.keys(document['paths'] as Json)).toContain(TRASH_LIST);
      const pathItem = deref(document, (document['paths'] as Json)[TRASH_LIST]);
      expect(Object.keys(pathItem)).toContain('get');
      const operation = deref(document, pathItem['get']);
      expect(isObject(operation['responses'])).toBe(true);
      expect(Object.keys(operation['responses'] as Json)).toEqual(expect.arrayContaining(['200', '503']));
    });

    it('Task-7 listApiRoutes が { method: GET, path: /api/trash } を含む', () => {
      const keys = listApiRoutes(makeApp(DAYS_30)).map((route) => `${route.method} ${route.path}`);

      expect(keys).toContain(`GET ${TRASH_LIST}`);
    });

    it('Task-7 ベースパス /filetto の下では、GET /filetto/api/trash が 200', async () => {
      const app = makeApp(DAYS_30, { basePath: '/filetto' });

      const body = await getList(app, `/filetto${TRASH_LIST}`);

      expect(body).toEqual({ retention: 'days', retentionDays: 30, items: [] });
    });
  });

  describe('[12] 予告を通知する経路を持たない', () => {
    it.each([
      ['保持期間 30 日', DAYS_30],
      ['無期限', UNLIMITED],
    ])('F-001/AC-12 %s で、listApiRoutes のどの経路のパスにも、通知に当たる語が無い', (_label, retention) => {
      const routes = listApiRoutes(makeApp(retention));
      expect(routes.length).toBeGreaterThan(0);

      const offending = routes
        .map((route) => route.path)
        .filter((routePath) => NOTICE_WORDS.some((word) => routePath.toLowerCase().includes(word)));

      expect(offending).toEqual([]);
    });

    it('F-001/AC-12 OpenAPI の文書のどの応答にも、内容の型 text/event-stream が無い', async () => {
      const document = await openApiDocument(makeApp(DAYS_30));
      const contentTypes: string[] = [];
      let responseCount = 0;

      function collect(responses: unknown): void {
        if (!isObject(responses)) return;
        for (const response of Object.values(responses)) {
          const resolved = deref(document, response);
          responseCount += 1;
          const content = resolved['content'];
          if (isObject(content)) contentTypes.push(...Object.keys(content).map((type) => type.toLowerCase()));
        }
      }

      expect(isObject(document['paths'])).toBe(true);
      for (const rawPathItem of Object.values(document['paths'] as Json)) {
        const pathItem = deref(document, rawPathItem);
        for (const method of HTTP_METHODS) {
          if (pathItem[method] === undefined) continue;
          collect(deref(document, pathItem[method])['responses']);
        }
      }
      const components = document['components'];
      if (isObject(components)) collect(components['responses']);

      expect(responseCount).toBeGreaterThan(0);
      expect(contentTypes.filter((type) => type.includes('text/event-stream'))).toEqual([]);
    });
  });

  describe('[13] 応答に予告に当たる欄が無い', () => {
    it.each([
      ['保持期間 30 日', DAYS_30],
      ['無期限', UNLIMITED],
    ])('F-001/AC-12 %s で、本文の最上位のキーは retention・retentionDays・items だけ、各項目のキーは id・originalPath・deletedAt・size・remainingDays だけ', async (_label, retention) => {
      const app = makeApp(retention);
      await deleteFile(app, 'readme.txt');
      await deleteFile(app, 'docs/a.txt');
      // one day before the limit of a 30-day retention: the moment a notice would be tempting
      nowMs = T0 + 29 * DAY;

      const body = await getList(app);

      expect(Object.keys(body).sort()).toEqual(TOP_KEYS);
      expect(body.items).toHaveLength(2);
      for (const item of body.items) {
        expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
      }
    });

    it('F-001/AC-12 応答のヘッダーに Link・Refresh が無く、content-type は application/json', async () => {
      const app = makeApp(DAYS_30);
      await deleteFile(app, 'docs/a.txt');
      nowMs = T0 + 29 * DAY;

      const response = await send(app, TRASH_LIST);

      expect(response.status).toBe(200);
      expect(response.headers.get('link')).toBeNull();
      expect(response.headers.get('refresh')).toBeNull();
      expect(response.headers.get('content-type') ?? '').toContain('application/json');
    });
  });

  describe('[14] 読み取りだけ', () => {
    it('Task-7 GET /api/trash を呼んでも、原本ディレクトリ・ゴミ箱のディレクトリ・trash.list() は変わらない', async () => {
      const app = makeApp(DAYS_30);
      await deleteFile(app, 'readme.txt');
      nowMs = T0 + DAY;
      await deleteFile(app, 'docs/a.txt');
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);
      const listBefore = await trash.list();

      const first = await getList(app);
      const second = await getList(app);

      expect(second).toEqual(first);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(await trash.list()).toEqual(listBefore);
    });

    it('Task-7 期限を過ぎた項目も、GET /api/trash では消えない', async () => {
      const app = makeApp(DAYS_30);
      const id = await deleteFile(app, 'docs/a.txt');
      nowMs = T0 + 100 * DAY;
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);
      const listBefore = await trash.list();
      expect(listBefore.map((item) => item.id)).toEqual([id]);

      const first = await getList(app);
      const second = await getList(app);

      expect(first.items.map((item) => item.id)).toEqual([id]);
      expect(second.items.map((item) => item.id)).toEqual([id]);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(await trash.list()).toEqual(listBefore);
    });
  });

  describe('[15] 物理削除の経路を持たない', () => {
    it('Task-7 DELETE /api/trash は 404 で、項目も実体も残る', async () => {
      const app = makeApp(DAYS_30);
      const id = await deleteFile(app, 'docs/a.txt');
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const response = await send(app, TRASH_LIST, { method: 'DELETE' });

      expect(response.status).toBe(404);
      expect((await trash.list()).map((item) => item.id)).toEqual([id]);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
    });

    it('Task-7 DELETE /api/trash/{実在の id} は 404 で、項目も実体も残る', async () => {
      const app = makeApp(DAYS_30);
      const id = await deleteFile(app, 'docs/a.txt');
      const sourceBefore = snapshot(sourceDir);
      const trashBefore = snapshot(trashDir);

      const response = await send(app, `${TRASH_LIST}/${encodeURIComponent(id)}`, { method: 'DELETE' });

      expect(response.status).toBe(404);
      expect((await trash.list()).map((item) => item.id)).toEqual([id]);
      expect(snapshot(trashDir)).toEqual(trashBefore);
      expect(snapshot(sourceDir)).toEqual(sourceBefore);
    });

    it('Task-7 listApiRoutes に、/api/trash で始まるパスの DELETE の経路が無い', () => {
      const routes = listApiRoutes(makeApp(DAYS_30));

      expect(routes.filter((route) => route.method.toUpperCase() === 'DELETE' && route.path.startsWith(TRASH_LIST))).toEqual([]);
    });
  });
});
