import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, listApiRoutes } from '../../src/api/index.js';
import { openFileKeys } from '../../src/files/index.js';
import type { FileKeys } from '../../src/files/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { VersionStoreError, openVersionReadLog, openVersionStore } from '../../src/version/index.js';
import type {
  VerificationReport,
  VersionReadLog,
  VersionRecord,
  VersionStore,
} from '../../src/version/index.js';

const LOCAL_HOST = '127.0.0.1:8787';
const OPENAPI = '/api/openapi.json';
const VERSIONS = '/api/versions';
const VERSION_ITEM = '/api/versions/{versionId}';
const LONG_TIMEOUT_MS = 60_000;
const T0 = Date.parse('2026-01-02T03:04:05.678Z');
const A_PATH = 'docs/a.txt';
const A_CURRENT = 'content of docs/a.txt (current)\n';
/** Two pieces that appear nowhere else: the head and the tail of the bytes a broken store hands back. */
const LEAK_HEAD = 'ZZQ-LEAK-HEAD-7f3a91';
const LEAK_TAIL = 'QXV-LEAK-TAIL-c20e58';

const encoder = new TextEncoder();
const TEXT_V1 = encoder.encode('first version of docs/a.txt\n');
const TEXT_V2 = encoder.encode('second version of docs/a.txt\n');
const JAPANESE = encoder.encode('日本語のテキスト。二つ目の版です。\n改行と絵文字以外の全角文字:漢字・ひらがな・カタカナ\n');
const BINARY = Uint8Array.from({ length: 512 }, (_unused, index) => index % 256);

type Json = Record<string, unknown>;

interface RequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly host?: string;
}

async function send(app: Hono, target: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  headers['host'] = options.host ?? LOCAL_HOST;
  return await app.request(target, { method: options.method ?? 'GET', headers });
}

function listUrl(relativePath: string): string {
  return `${VERSIONS}?path=${encodeURIComponent(relativePath)}`;
}

function itemUrl(versionId: string, relativePath: string): string {
  return `${VERSIONS}/${encodeURIComponent(versionId)}?path=${encodeURIComponent(relativePath)}`;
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

function sameBytes(actual: Uint8Array, expected: Uint8Array): boolean {
  return Buffer.compare(Buffer.from(actual), Buffer.from(expected)) === 0;
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`no item at index ${index} (length ${items.length})`);
  }
  return item;
}

/** Bytes that differ from every saved content and carry the two leak markers. */
function leakingBytes(): Uint8Array {
  return encoder.encode(`${LEAK_HEAD} these bytes are not the saved version ${LEAK_TAIL}`);
}

/**
 * A VersionStore that keeps the versions in memory. `readImpl` and `listImpl` replace the answer of
 * `read` and `list` (a return value or a thrown error) for the test.
 */
class FakeVersionStore implements VersionStore {
  readImpl: ((fileKey: string, versionId: string) => Promise<Uint8Array>) | undefined;
  listImpl: ((fileKey: string) => Promise<readonly VersionRecord[]>) | undefined;
  private readonly saved = new Map<string, { record: VersionRecord; content: Uint8Array }[]>();
  private tick = 0;

  async save(fileKey: string, content: Uint8Array): Promise<VersionRecord> {
    const versions = this.saved.get(fileKey) ?? [];
    const record: VersionRecord = {
      versionId: `v${versions.length + 1}`,
      fileKey,
      contentHash: createHash('sha256').update(content).digest('hex'),
      size: content.byteLength,
      savedAt: new Date(T0 + this.tick * 1000).toISOString(),
    };
    this.tick += 1;
    versions.push({ record, content: Uint8Array.from(content) });
    this.saved.set(fileKey, versions);
    return record;
  }

  /** The stored records, whatever `listImpl` says (what the test compares against). */
  records(fileKey: string): readonly VersionRecord[] {
    return (this.saved.get(fileKey) ?? []).map((version) => version.record);
  }

  async list(fileKey: string): Promise<readonly VersionRecord[]> {
    if (this.listImpl !== undefined) {
      return await this.listImpl(fileKey);
    }
    return this.records(fileKey);
  }

  async read(fileKey: string, versionId: string): Promise<Uint8Array> {
    const found = (this.saved.get(fileKey) ?? []).find((version) => version.record.versionId === versionId);
    if (found === undefined) {
      throw new VersionStoreError('not-found', 'no such version');
    }
    if (this.readImpl !== undefined) {
      return await this.readImpl(fileKey, versionId);
    }
    return Uint8Array.from(found.content);
  }

  async deleteAll(fileKey: string): Promise<number> {
    const count = (this.saved.get(fileKey) ?? []).length;
    this.saved.delete(fileKey);
    return count;
  }

  async verify(): Promise<VerificationReport> {
    return { startedAt: new Date(T0).toISOString(), checked: 0, corrupted: [], removedTemporary: [] };
  }

  async verificationLog(): Promise<readonly VerificationReport[]> {
    return [];
  }

  async close(): Promise<void> {
    // nothing to release
  }
}

describe('バージョンの REST API(GET /api/versions、GET /api/versions/{versionId})', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledger: Ledger;
  let fileKeys: FileKeys;
  let source: Awaited<ReturnType<typeof openSourceRoot>>;
  let nowMs: number;

  const clock = (): Date => new Date(nowMs);

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-versions-api-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), 'hello filetto\n');
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CURRENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'b.txt'), 'content of docs/b.txt\n');

    nowMs = T0;
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    fileKeys = openFileKeys(ledger);
    source = await openSourceRoot(sourceDir);
  });

  afterEach(() => {
    try {
      ledger.close();
    } catch {
      // cleanup only
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function openApiDocument(app: Hono): Promise<Json> {
    const response = await send(app, OPENAPI);
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(isObject(body)).toBe(true);
    return body as Json;
  }

  describe('本物の VersionStore', { timeout: LONG_TIMEOUT_MS }, () => {
    let versions: VersionStore;
    let fileKey: string;
    let app: Hono;

    beforeEach(async () => {
      versions = await openVersionStore({ storagePath: path.join(tempRoot, 'store') });
      fileKey = fileKeys.assign(A_PATH);
      app = createApp({ source, versions, fileKeys, versionReadLog: openVersionReadLog({ ledger, clock }), clock });
    }, LONG_TIMEOUT_MS);

    afterEach(async () => {
      try {
        await versions.close();
      } catch {
        // cleanup only
      }
    }, LONG_TIMEOUT_MS);

    describe('[5] 一覧', () => {
      it('F-001/AC-16 GET /api/versions?path=docs/a.txt は 200 で、本文は path と、保管した順の versions(fileKey を含まない)', async () => {
        const first = await versions.save(fileKey, TEXT_V1);
        const second = await versions.save(fileKey, BINARY);
        const third = await versions.save(fileKey, JAPANESE);
        const listed = await versions.list(fileKey);
        expect(listed).toHaveLength(3);

        const response = await send(app, listUrl(A_PATH));

        expect(response.status).toBe(200);
        const body: unknown = await response.json();
        expect(isObject(body)).toBe(true);
        expect(Object.keys(body as Json).sort()).toEqual(['path', 'versions']);
        expect((body as Json)['path']).toBe(A_PATH);
        const items = (body as Json)['versions'];
        expect(Array.isArray(items)).toBe(true);
        const versionItems = items as Json[];
        expect(versionItems.map((item) => item['versionId'])).toEqual([
          first.versionId,
          second.versionId,
          third.versionId,
        ]);
        for (const [index, item] of versionItems.entries()) {
          const same = at(listed, index);
          expect(item).toMatchObject({
            versionId: same.versionId,
            savedAt: same.savedAt,
            size: same.size,
            contentHash: same.contentHash,
          });
          expect(Object.keys(item)).not.toContain('fileKey');
        }
      });
    });

    describe('[6] 取得', () => {
      it('F-001/AC-16 GET /api/versions/{versionId}?path=docs/a.txt は 200 で、本文のバイト列がその版の内容と一致する(バイナリと日本語のテキスト)', async () => {
        const binary = await versions.save(fileKey, BINARY);
        const japanese = await versions.save(fileKey, JAPANESE);
        expect(binary.versionId).not.toBe(japanese.versionId);

        for (const [record, content] of [
          [binary, BINARY],
          [japanese, JAPANESE],
        ] as const) {
          const response = await send(app, itemUrl(record.versionId, A_PATH));

          expect(response.status, `status of ${record.versionId}`).toBe(200);
          expect(response.headers.get('content-type') ?? '').toContain('application/octet-stream');
          expect(response.headers.get('content-length')).toBe(String(content.byteLength));
          const bytes = new Uint8Array(await response.arrayBuffer());
          expect(bytes.byteLength).toBe(content.byteLength);
          expect(sameBytes(bytes, content), `bytes of ${record.versionId}`).toBe(true);
        }
      });

      it('F-001/AC-16 古い版を取得しても、原本の今の内容ではなく、その版の内容が返る', async () => {
        const old = await versions.save(fileKey, TEXT_V1);
        await versions.save(fileKey, TEXT_V2);

        const response = await send(app, itemUrl(old.versionId, A_PATH));

        expect(response.status).toBe(200);
        expect(sameBytes(new Uint8Array(await response.arrayBuffer()), TEXT_V1)).toBe(true);
      });
    });

    describe('[7] 取得は読み取りだけ', () => {
      it('F-001/AC-16 一覧と取得の後も、versions.list(fileKey) と原本ディレクトリは変わらない', async () => {
        const first = await versions.save(fileKey, BINARY);
        const second = await versions.save(fileKey, JAPANESE);
        const listBefore = await versions.list(fileKey);
        const sourceBefore = snapshot(sourceDir);

        expect((await send(app, listUrl(A_PATH))).status).toBe(200);
        for (const record of [first, second, first]) {
          const response = await send(app, itemUrl(record.versionId, A_PATH));
          expect(response.status).toBe(200);
          await response.arrayBuffer();
        }

        expect(await versions.list(fileKey)).toEqual(listBefore);
        expect(snapshot(sourceDir)).toEqual(sourceBefore);
        expect(fs.readFileSync(path.join(sourceDir, 'docs', 'a.txt'), 'utf8')).toBe(A_CURRENT);
      });
    });
  });

  describe('偽物の VersionStore', () => {
    let versions: FakeVersionStore;
    let readLog: VersionReadLog;
    let fileKey: string;
    let v1: VersionRecord;
    let v2: VersionRecord;
    let app: Hono;

    beforeEach(async () => {
      versions = new FakeVersionStore();
      readLog = openVersionReadLog({ ledger, clock });
      fileKey = fileKeys.assign(A_PATH);
      v1 = await versions.save(fileKey, TEXT_V1);
      v2 = await versions.save(fileKey, TEXT_V2);
      app = createApp({ source, versions, fileKeys, versionReadLog: readLog, clock });
    });

    /** Asserts a 500 of the promised shape that carries no part of the bytes the store handed back. */
    async function expectCorrupted(response: Response): Promise<void> {
      expect(response.status).toBe(500);
      expect(response.headers.get('content-type') ?? '').toContain('application/json');
      const headerText = [...response.headers.entries()].map(([name, value]) => `${name}: ${value}`).join('\n');
      const text = Buffer.from(await response.arrayBuffer()).toString('latin1');
      const body: unknown = JSON.parse(text);
      expect(isObject(body)).toBe(true);
      expect(Object.keys(body as Json)).toEqual(['error']);
      const error = (body as Json)['error'];
      expect(isObject(error)).toBe(true);
      expect(Object.keys(error as Json).sort()).toEqual(['code', 'message']);
      expect((error as Json)['code']).toBe('version-corrupted');
      expect(typeof (error as Json)['message']).toBe('string');
      for (const marker of [LEAK_HEAD, LEAK_TAIL]) {
        expect(text).not.toContain(marker);
        expect(headerText).not.toContain(marker);
        expect(text).not.toContain(Buffer.from(marker).toString('base64'));
        expect(text).not.toContain(Buffer.from(marker).toString('hex'));
      }
    }

    describe('[8] 存在しないバージョン', () => {
      it.each([['v999'], ['zz-no-such-version-41c7'], ['0'], ['%E7%89%88']])(
        'F-001/AC-29 存在しない versionId(%s)の取得は 404(not-found)',
        async (versionId) => {
          const response = await send(app, `${VERSIONS}/${versionId}?path=${encodeURIComponent(A_PATH)}`);

          await expectError(response, 404, 'not-found');
        },
      );

      it('F-001/AC-29 別のファイルの版の versionId を、版の数が足りないファイルに指定すると 404(not-found)', async () => {
        const otherKey = fileKeys.assign('docs/b.txt');
        await versions.save(otherKey, TEXT_V1);
        const third = await versions.save(fileKey, JAPANESE);
        expect(third.versionId).toBe('v3');

        await expectError(await send(app, itemUrl('v3', 'docs/b.txt')), 404, 'not-found');
      });
    });

    describe('[9] 版の無いパス', () => {
      it('F-001/AC-29 fileKey の対応が無いパス(版を保管したことが無いファイル)は、一覧も取得も 404(not-found)', async () => {
        expect(fileKeys.find('readme.txt')).toBeUndefined();

        await expectError(await send(app, listUrl('readme.txt')), 404, 'not-found');
        await expectError(await send(app, itemUrl(v1.versionId, 'readme.txt')), 404, 'not-found');
        expect(fileKeys.find('readme.txt')).toBeUndefined();
      });

      it('F-001/AC-29 fileKey の対応は在るが版が 1 つも無いパスは、一覧も取得も 404(not-found)', async () => {
        const emptyKey = fileKeys.assign('docs/b.txt');
        expect(await versions.list(emptyKey)).toEqual([]);

        await expectError(await send(app, listUrl('docs/b.txt')), 404, 'not-found');
        await expectError(await send(app, itemUrl(v1.versionId, 'docs/b.txt')), 404, 'not-found');
      });

      it('F-001/AC-29 実在しないパスは、一覧も取得も 404', async () => {
        expect((await send(app, listUrl('docs/no-such-file.txt'))).status).toBe(404);
        expect((await send(app, itemUrl(v1.versionId, 'docs/no-such-file.txt'))).status).toBe(404);
      });
    });

    describe('[10] ハッシュが一致しない取得は内容を返さない', () => {
      it('F-001/AC-25 取り出した内容の SHA-256 が contentHash と一致しないとき、500(version-corrupted)で、応答に取り出した内容が現れない', async () => {
        versions.readImpl = async () => leakingBytes();

        await expectCorrupted(await send(app, itemUrl(v1.versionId, A_PATH)));
      });

      it('F-001/AC-25 取り出した内容が、同じファイルの別の版の内容だったときも、500(version-corrupted)', async () => {
        versions.readImpl = async () => Uint8Array.from(TEXT_V2);

        const response = await send(app, itemUrl(v1.versionId, A_PATH));

        expect(response.status).toBe(500);
        const text = await response.text();
        expect((JSON.parse(text) as { error: { code: unknown } }).error.code).toBe('version-corrupted');
        expect(text).not.toContain('second version of docs/a.txt');
      });

      it('F-001/AC-25 取り出した内容が空のバイト列だったときも、500(version-corrupted)', async () => {
        versions.readImpl = async () => new Uint8Array(0);

        await expectError(await send(app, itemUrl(v2.versionId, A_PATH)), 500, 'version-corrupted');
      });
    });

    describe('[11] ハッシュが一致しない取得を記録する', () => {
      it('F-001/AC-25 versionReadLog に 1 件増え、fileKey・versionId がそのバージョンのもの、reason は hash-mismatch', async () => {
        versions.readImpl = async () => leakingBytes();
        expect(readLog.list()).toEqual([]);

        expect((await send(app, itemUrl(v2.versionId, A_PATH))).status).toBe(500);

        const recorded = readLog.list();
        expect(recorded).toHaveLength(1);
        expect(at(recorded, 0)).toMatchObject({ fileKey, versionId: v2.versionId, reason: 'hash-mismatch' });
      });

      it('F-001/AC-25 2 回取得すると 2 件になる', async () => {
        versions.readImpl = async () => leakingBytes();

        expect((await send(app, itemUrl(v1.versionId, A_PATH))).status).toBe(500);
        expect((await send(app, itemUrl(v1.versionId, A_PATH))).status).toBe(500);

        const recorded = readLog.list();
        expect(recorded).toHaveLength(2);
        for (const failure of recorded) {
          expect(failure).toMatchObject({ fileKey, versionId: v1.versionId, reason: 'hash-mismatch' });
        }
      });
    });

    describe('[12] 取り出せないバージョン', () => {
      it('F-001/AC-25 read が VersionStoreError(failed)を投げるとき、500(version-corrupted)で、versionReadLog に reason unreadable が 1 件増える', async () => {
        versions.readImpl = async () => {
          throw new VersionStoreError('failed', `cannot take the version out ${LEAK_HEAD}`);
        };

        const response = await send(app, itemUrl(v1.versionId, A_PATH));

        expect(response.headers.get('content-type') ?? '').toContain('application/json');
        await expectError(response, 500, 'version-corrupted');
        const recorded = readLog.list();
        expect(recorded).toHaveLength(1);
        expect(at(recorded, 0)).toMatchObject({ fileKey, versionId: v1.versionId, reason: 'unreadable' });
      });
    });

    describe('[13] versionReadLog を渡さない', () => {
      it('F-001/AC-25 versionReadLog を渡さない createApp でも、ハッシュが一致しない取得は 500(version-corrupted)で、内容を返さない', async () => {
        const bare = createApp({ source, versions, fileKeys, clock });
        versions.readImpl = async () => leakingBytes();

        await expectCorrupted(await send(bare, itemUrl(v1.versionId, A_PATH)));
      });
    });

    describe('[14] ハッシュが一致する取得', () => {
      it('Task-9 ハッシュが一致する取得は 200 で内容を返し、versionReadLog に記録は増えない', async () => {
        const first = await send(app, itemUrl(v1.versionId, A_PATH));
        const second = await send(app, itemUrl(v2.versionId, A_PATH));

        expect(first.status).toBe(200);
        expect(sameBytes(new Uint8Array(await first.arrayBuffer()), TEXT_V1)).toBe(true);
        expect(second.status).toBe(200);
        expect(sameBytes(new Uint8Array(await second.arrayBuffer()), TEXT_V2)).toBe(true);
        expect(readLog.list()).toEqual([]);
      });
    });

    describe('[15] 保管領域を開けなかった(versions を渡さない)', () => {
      it('F-001/AC-22 deps.versions を渡さないとき、一覧も取得も 503(versions-unavailable)', async () => {
        const degraded = createApp({ source, fileKeys });

        await expectError(await send(degraded, listUrl(A_PATH)), 503, 'versions-unavailable');
        await expectError(await send(degraded, itemUrl(v1.versionId, A_PATH)), 503, 'versions-unavailable');
      });

      it('F-001/AC-22 同じアプリで、GET /api/health と GET /api/files?path=docs は 200 のまま', async () => {
        const degraded = createApp({ source, fileKeys });
        expect((await send(degraded, listUrl(A_PATH))).status).toBe(503);

        expect((await send(degraded, '/api/health')).status).toBe(200);
        expect((await send(degraded, filesUrl('docs'))).status).toBe(200);
      });
    });

    describe('[16] 保管領域を使えない', () => {
      const unavailable = async (): Promise<never> => {
        throw new VersionStoreError('unavailable', 'the storage cannot be used');
      };

      it('F-001/AC-22 list が VersionStoreError(unavailable)を投げるとき、一覧は 503(versions-unavailable)で、GET /api/files は 200 のまま', async () => {
        versions.listImpl = unavailable;

        await expectError(await send(app, listUrl(A_PATH)), 503, 'versions-unavailable');
        expect((await send(app, filesUrl('docs'))).status).toBe(200);
      });

      it('F-001/AC-22 read が VersionStoreError(unavailable)を投げるとき、取得は 503(versions-unavailable)で、GET /api/files は 200 のまま', async () => {
        versions.readImpl = unavailable;

        await expectError(await send(app, itemUrl(v1.versionId, A_PATH)), 503, 'versions-unavailable');
        expect((await send(app, filesUrl('docs'))).status).toBe(200);
      });

      it('F-001/AC-22 list も read も VersionStoreError(unavailable)を投げるとき、一覧も取得も 503(versions-unavailable)', async () => {
        versions.listImpl = unavailable;
        versions.readImpl = unavailable;

        await expectError(await send(app, listUrl(A_PATH)), 503, 'versions-unavailable');
        await expectError(await send(app, itemUrl(v1.versionId, A_PATH)), 503, 'versions-unavailable');
        expect((await send(app, filesUrl('docs'))).status).toBe(200);
      });

      it('F-001/AC-22 deps.fileKeys を渡さないとき、一覧も取得も 503(versions-unavailable)', async () => {
        const withoutKeys = createApp({ source, versions, versionReadLog: readLog, clock });

        await expectError(await send(withoutKeys, listUrl(A_PATH)), 503, 'versions-unavailable');
        await expectError(await send(withoutKeys, itemUrl(v1.versionId, A_PATH)), 503, 'versions-unavailable');
      });
    });

    describe('[17] path の検査', () => {
      it('F-001/AC-31 path が原本ディレクトリの外(../x)を指すとき、一覧も取得も 400(outside-root)', async () => {
        await expectError(await send(app, listUrl('../x')), 400, 'outside-root');
        await expectError(await send(app, itemUrl(v1.versionId, '../x')), 400, 'outside-root');
      });

      it('F-001/AC-31 path を省くと、一覧も取得も 400(invalid-request)', async () => {
        await expectError(await send(app, VERSIONS), 400, 'invalid-request');
        await expectError(await send(app, `${VERSIONS}/${v1.versionId}`), 400, 'invalid-request');
      });
    });

    describe('[18] Host と Origin の検査', () => {
      it('Task-9 Host が evil.example のとき、一覧も取得も 403(forbidden-host)', async () => {
        await expectError(await send(app, listUrl(A_PATH), { host: 'evil.example' }), 403, 'forbidden-host');
        await expectError(
          await send(app, itemUrl(v1.versionId, A_PATH), { host: 'evil.example' }),
          403,
          'forbidden-host',
        );
      });

      it('Task-9 Origin が https://evil.example のとき、一覧も取得も 403(forbidden-origin)', async () => {
        const headers = { origin: 'https://evil.example' };

        await expectError(await send(app, listUrl(A_PATH), { headers }), 403, 'forbidden-origin');
        await expectError(await send(app, itemUrl(v1.versionId, A_PATH), { headers }), 403, 'forbidden-origin');
      });
    });

    describe('[19] OpenAPI', () => {
      it("Task-9 OpenAPI の文書の paths['/api/versions'] に get がある", async () => {
        const document = await openApiDocument(app);

        expect(isObject(document['paths'])).toBe(true);
        expect(Object.keys(document['paths'] as Json)).toContain(VERSIONS);
        const pathItem = deref(document, (document['paths'] as Json)[VERSIONS]);
        expect(Object.keys(pathItem)).toContain('get');
      });

      it("Task-9 OpenAPI の文書の paths['/api/versions/{versionId}'] に get があり、responses に 200・404・500・503 がある", async () => {
        const document = await openApiDocument(app);

        expect(isObject(document['paths'])).toBe(true);
        expect(Object.keys(document['paths'] as Json)).toContain(VERSION_ITEM);
        const pathItem = deref(document, (document['paths'] as Json)[VERSION_ITEM]);
        expect(Object.keys(pathItem)).toContain('get');
        const operation = deref(document, pathItem['get']);
        expect(isObject(operation['responses'])).toBe(true);
        expect(Object.keys(operation['responses'] as Json)).toEqual(
          expect.arrayContaining(['200', '404', '500', '503']),
        );
      });

      it('Task-9 listApiRoutes が GET /api/versions と GET /api/versions/{versionId} を含む', () => {
        const keys = listApiRoutes(app).map((route) => `${route.method} ${route.path}`);

        expect(keys).toContain(`GET ${VERSIONS}`);
        expect(keys).toContain(`GET ${VERSION_ITEM}`);
      });
    });

    describe('[20] バージョンを消す・巻き戻す経路を持たない', () => {
      it.each([
        ['DELETE /api/versions?path=…', 'DELETE', (): string => listUrl(A_PATH)],
        ['DELETE /api/versions/{versionId}?path=…', 'DELETE', (): string => itemUrl('v1', A_PATH)],
        [
          'POST /api/versions/{versionId}/restore?path=…',
          'POST',
          (): string => `${VERSIONS}/v1/restore?path=${encodeURIComponent(A_PATH)}`,
        ],
        ['PUT /api/versions/{versionId}?path=…', 'PUT', (): string => itemUrl('v1', A_PATH)],
      ])('Task-9 %s は 404 で、versions.list(fileKey) は変わらない', async (_label, method, target) => {
        expect(v1.versionId).toBe('v1');
        const listBefore = await versions.list(fileKey);
        expect(listBefore).toHaveLength(2);
        const sourceBefore = snapshot(sourceDir);

        const response = await send(app, target(), { method });

        expect(response.status).toBe(404);
        expect(await versions.list(fileKey)).toEqual(listBefore);
        expect(snapshot(sourceDir)).toEqual(sourceBefore);
      });
    });
  });
});
