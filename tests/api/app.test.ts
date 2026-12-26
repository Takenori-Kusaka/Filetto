import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceEntry, SourceRoot } from '../../src/storage/index.js';

const LOCAL_HOST = '127.0.0.1:8787';
const SECRET_MESSAGE = 'secret-internal-detail';
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** Paths that point outside the source directory: [label, value of the path parameter]. */
const OUTSIDE_PATHS: ReadonlyArray<readonly [string, string]> = [
  ['.. だけ', '..'],
  ['../x', '../x'],
  ['a/../../x', 'a/../../x'],
  ['a/b/../../../x', 'a/b/../../../x'],
  ['区切りが \\ の ..\\x', '..\\x'],
  ['外に実在するファイル ../outside/secret.txt', '../outside/secret.txt'],
  ['絶対パス /etc/passwd', '/etc/passwd'],
  ['/ だけ', '/'],
  ['絶対パス C:\\Windows', 'C:\\Windows'],
  ['絶対パス C:/Windows', 'C:/Windows'],
  ['UNC の \\\\server\\share\\x', '\\\\server\\share\\x'],
  ['ドライブ文字つき C:x', 'C:x'],
  ['NUL 文字を含む', 'a\0b'],
];

interface RequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** The Host header. `null` sends the request without one. */
  readonly host?: string | null;
}

async function send(app: Hono, target: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.host !== null) {
    headers['host'] = options.host ?? LOCAL_HOST;
  }
  return await app.request(target, { method: options.method ?? 'GET', headers });
}

function filesUrl(relativePath: string): string {
  return `/api/files?path=${encodeURIComponent(relativePath)}`;
}

/** The response must be an error of the promised shape; returns the raw body text. */
async function expectError(response: Response, status: number, code: string): Promise<string> {
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type') ?? '').toMatch(/^application\/json\b/i);
  const text = await response.text();
  const body = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
  expect(typeof body.error).toBe('object');
  expect(body.error).not.toBeNull();
  expect(body.error?.code).toBe(code);
  expect(typeof body.error?.message).toBe('string');
  expect((body.error?.message as string).length).toBeGreaterThan(0);
  return text;
}

function varyNames(response: Response): string[] {
  return (response.headers.get('vary') ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== '');
}

interface Calls {
  readonly list: string[];
  readonly stat: string[];
  readonly openRead: string[];
}

/** A source that checks paths with the real rules and records every operation that reaches it. */
function recording(real: SourceRoot): { source: SourceRoot; calls: Calls } {
  const calls: Calls = { list: [], stat: [], openRead: [] };
  const source: SourceRoot = {
    rootPath: real.rootPath,
    resolve: (relativePath: string) => real.resolve(relativePath),
    list: (relativePath: string) => {
      calls.list.push(relativePath);
      return real.list(relativePath);
    },
    stat: (relativePath: string) => {
      calls.stat.push(relativePath);
      return real.stat(relativePath);
    },
    openRead: (relativePath: string) => {
      calls.openRead.push(relativePath);
      return real.openRead(relativePath);
    },
  };
  return { source, calls };
}

/** A source that never touches the disk. `list` is the given function. */
function fakeSource(list: (relativePath: string) => Promise<readonly SourceEntry[]>): {
  source: SourceRoot;
  calls: Calls;
} {
  const calls: Calls = { list: [], stat: [], openRead: [] };
  const source: SourceRoot = {
    rootPath: path.join(os.tmpdir(), 'filetto-fake-root-that-does-not-exist'),
    resolve: (relativePath: string) => (relativePath === '.' ? '' : relativePath),
    list: (relativePath: string) => {
      calls.list.push(relativePath);
      return list(relativePath);
    },
    stat: (relativePath: string) => {
      calls.stat.push(relativePath);
      return Promise.reject(new Error('the fake has no stat'));
    },
    openRead: (relativePath: string): Promise<Readable> => {
      calls.openRead.push(relativePath);
      return Promise.reject(new Error('the fake has no openRead'));
    },
  };
  return { source, calls };
}

function expectNoOperation(calls: Calls): void {
  expect(calls.list).toEqual([]);
  expect(calls.stat).toEqual([]);
  expect(calls.openRead).toEqual([]);
}

interface SnapshotItem {
  readonly path: string;
  readonly kind: 'file' | 'directory' | 'link';
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

/** Every file and directory below `dir`: content hash, size and modification time. Links are not followed. */
function snapshot(dir: string): SnapshotItem[] {
  const items: SnapshotItem[] = [];
  const walk = (current: string, relative: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const absolute = path.join(current, name);
      const rel = relative === '' ? name : `${relative}/${name}`;
      const info = fs.lstatSync(absolute);
      if (info.isSymbolicLink()) {
        items.push({ path: rel, kind: 'link', size: 0, mtimeMs: info.mtimeMs, sha256: '' });
      } else if (info.isDirectory()) {
        items.push({ path: rel, kind: 'directory', size: 0, mtimeMs: info.mtimeMs, sha256: '' });
        walk(absolute, rel);
      } else {
        items.push({
          path: rel,
          kind: 'file',
          size: info.size,
          mtimeMs: info.mtimeMs,
          sha256: createHash('sha256').update(fs.readFileSync(absolute)).digest('hex'),
        });
      }
    }
  };
  walk(dir, '');
  return items;
}

const FAKE_ENTRIES: readonly SourceEntry[] = [
  {
    name: 'deep',
    path: 'docs/deep',
    kind: 'directory',
    size: 0,
    modifiedAt: '2024-01-02T03:04:05.000Z',
  },
  {
    name: 'guide.md',
    path: 'docs/guide.md',
    kind: 'file',
    size: 42,
    modifiedAt: '2024-05-06T07:08:09.000Z',
  },
];

describe('REST API(createApp)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let outsideDir: string;

  const README = Buffer.from('hello filetto\n', 'utf8');
  const GUIDE = Buffer.from('# guide\n', 'utf8');

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-'));
    sourceDir = path.join(tempRoot, 'source');
    outsideDir = path.join(tempRoot, 'outside');
    fs.mkdirSync(path.join(sourceDir, 'docs', 'deep'), { recursive: true });
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(sourceDir, 'readme.txt'), README);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'guide.md'), GUIDE);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'deep', 'note.txt'), 'deep note');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside secret');
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function fakeApp(extra: { allowedOrigins?: readonly string[]; allowedHosts?: readonly string[] } = {}): {
    app: Hono;
    calls: Calls;
  } {
    const { source, calls } = fakeSource(() => Promise.resolve(FAKE_ENTRIES));
    return { app: createApp({ source, ...extra }), calls };
  }

  async function realApp(): Promise<{ app: Hono; calls: Calls }> {
    const { source, calls } = recording(await openSourceRoot(sourceDir));
    return { app: createApp({ source }), calls };
  }

  describe('GET /api/health', () => {
    it('200 と { status: "ok" } を返す', async () => {
      const { app, calls } = fakeApp();

      const response = await send(app, '/api/health');

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type') ?? '').toMatch(/^application\/json\b/i);
      expect(await response.json()).toEqual({ status: 'ok' });
      expectNoOperation(calls);
    });
  });

  describe('GET /api/files', () => {
    it('source の一覧を { path, entries } の形で返す', async () => {
      const { app, calls } = fakeApp();

      const response = await send(app, filesUrl('docs'));

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type') ?? '').toMatch(/^application\/json\b/i);
      expect(await response.json()).toEqual({ path: 'docs', entries: FAKE_ENTRIES });
      expect(calls.list.length).toBe(1);
    });

    it('path を省くとルートの一覧を返す(実物の原本ディレクトリ)', async () => {
      const { app } = await realApp();

      const response = await send(app, '/api/files');

      expect(response.status).toBe(200);
      const body = (await response.json()) as { path: string; entries: SourceEntry[] };
      expect(body.path).toBe('');
      expect(body.entries.map((entry) => entry.name)).toEqual(['docs', 'readme.txt']);
      expect(body.entries.map((entry) => entry.path)).toEqual(['docs', 'readme.txt']);
      expect(body.entries.map((entry) => entry.kind)).toEqual(['directory', 'file']);
      expect(body.entries.map((entry) => entry.size)).toEqual([0, README.length]);
      for (const entry of body.entries) {
        expect(Object.keys(entry).sort()).toEqual(['kind', 'modifiedAt', 'name', 'path', 'size']);
        expect(entry.modifiedAt).toMatch(ISO_UTC);
      }
    });

    it('下の階層の一覧を返し、path は正規化した相対パスになる(実物の原本ディレクトリ)', async () => {
      const { app } = await realApp();

      const plain = await send(app, filesUrl('docs'));
      expect(plain.status).toBe(200);
      const plainBody = (await plain.json()) as { path: string; entries: SourceEntry[] };
      expect(plainBody.path).toBe('docs');
      expect(plainBody.entries.map((entry) => entry.path)).toEqual(['docs/deep', 'docs/guide.md']);
      expect(plainBody.entries.map((entry) => entry.size)).toEqual([0, GUIDE.length]);

      const unnormalized = await send(app, filesUrl('docs\\.\\deep\\..'));
      expect(unnormalized.status).toBe(200);
      expect(await unnormalized.json()).toEqual(plainBody);

      const root = await send(app, filesUrl('.'));
      expect(root.status).toBe(200);
      expect(((await root.json()) as { path: string }).path).toBe('');
    });

    it.each(OUTSIDE_PATHS)(
      'F-001/AC-31 原本ディレクトリの外を指すパスには 400(outside-root)を返し、一覧・stat・読み取りを実行しない: %s',
      async (_label, requested) => {
        const { app, calls } = await realApp();

        const response = await send(app, filesUrl(requested));

        await expectError(response, 400, 'outside-root');
        expectNoOperation(calls);
      },
    );

    it('F-001/AC-31 外を指すパスへの 400 の本文に、外のファイルの名前や内容を含めない', async () => {
      const { app, calls } = await realApp();

      const response = await send(app, filesUrl('../outside'));

      const text = await expectError(response, 400, 'outside-root');
      expect(text).not.toContain('secret.txt');
      expect(text).not.toContain('outside secret');
      expect(text).not.toContain('entries');
      expectNoOperation(calls);
    });

    it('F-001/AC-31 中に置かれたリンクをたどって外へ出るパスには 400(outside-root)を返し、外の一覧を返さない', async (ctx) => {
      try {
        fs.symlinkSync(outsideDir, path.join(sourceDir, 'link-out'), 'junction');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EPERM') {
          ctx.skip('ディレクトリのリンクを作れない環境(EPERM)');
          return;
        }
        throw error;
      }
      expect(fs.existsSync(path.join(sourceDir, 'link-out', 'secret.txt'))).toBe(true);
      const { app } = await realApp();

      const response = await send(app, filesUrl('link-out'));

      const text = await expectError(response, 400, 'outside-root');
      expect(text).not.toContain('secret.txt');
    });

    it('無いパスには 404(not-found)を返す(実物の原本ディレクトリ)', async () => {
      const { app } = await realApp();

      await expectError(await send(app, filesUrl('nope')), 404, 'not-found');
      await expectError(await send(app, filesUrl('docs/missing')), 404, 'not-found');
    });

    it('ディレクトリでないパスには 404(not-found)を返す(実物の原本ディレクトリ)', async () => {
      const { app } = await realApp();

      await expectError(await send(app, filesUrl('readme.txt')), 404, 'not-found');
      await expectError(await send(app, filesUrl('docs/guide.md')), 404, 'not-found');
    });

    it('中で想定外の例外が起きると 500(internal)を返し、例外の文言を本文に含めない', async () => {
      const { source, calls } = fakeSource(() => Promise.reject(new Error(SECRET_MESSAGE)));
      const app = createApp({ source });

      const response = await send(app, filesUrl('docs'));

      const text = await expectError(response, 500, 'internal');
      expect(text).not.toContain(SECRET_MESSAGE);
      expect(text).not.toContain('secret');
      expect(calls.list.length).toBe(1);
    });

    it('list が同期的に例外を投げても 500(internal)を返し、例外の文言を本文に含めない', async () => {
      const { source } = fakeSource(() => {
        throw new Error(SECRET_MESSAGE);
      });
      const app = createApp({ source });

      const response = await send(app, '/api/files');

      const text = await expectError(response, 500, 'internal');
      expect(text).not.toContain(SECRET_MESSAGE);
    });
  });

  describe('定義の無い経路', () => {
    it.each([['/api/nope'], ['/'], ['/api'], ['/api/files/extra'], ['/health']])(
      '%s には 404(not-found)を返す',
      async (target) => {
        const { app, calls } = fakeApp();

        await expectError(await send(app, target), 404, 'not-found');
        expectNoOperation(calls);
      },
    );
  });

  describe('Host の検査', () => {
    it.each([
      ['127.0.0.1'],
      ['127.0.0.1:8787'],
      ['localhost'],
      ['localhost:3000'],
      ['[::1]'],
      ['[::1]:8787'],
    ])('Host が %s の要求を通す', async (host) => {
      const { app } = fakeApp();

      const health = await send(app, '/api/health', { host });
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: 'ok' });

      const files = await send(app, filesUrl('docs'), { host });
      expect(files.status).toBe(200);
    });

    it.each([
      ['evil.example'],
      ['evil.example:8787'],
      ['127.0.0.1.evil.example'],
      ['localhost.evil.example:8787'],
      ['evil-localhost'],
      ['notlocalhost'],
      ['192.168.1.10:8787'],
      ['0.0.0.0:8787'],
      ['files.example'],
    ])('Host が %s の要求には 403(forbidden-host)を返し、操作を実行しない', async (host) => {
      const { app, calls } = fakeApp();

      await expectError(await send(app, '/api/health', { host }), 403, 'forbidden-host');
      await expectError(await send(app, filesUrl('docs'), { host }), 403, 'forbidden-host');
      await expectError(await send(app, '/api/nope', { host }), 403, 'forbidden-host');
      expectNoOperation(calls);
    });

    it('Host ヘッダーが無い要求には 403(forbidden-host)を返し、操作を実行しない', async () => {
      const { app, calls } = fakeApp();

      await expectError(await send(app, '/api/health', { host: null }), 403, 'forbidden-host');
      await expectError(await send(app, filesUrl('docs'), { host: null }), 403, 'forbidden-host');
      await expectError(await send(app, '/api/nope', { host: null }), 403, 'forbidden-host');
      expectNoOperation(calls);
    });

    it('allowedHosts に挙げたホスト名は、ポートの有無に依らず通す', async () => {
      const { app } = fakeApp({ allowedHosts: ['files.example', 'nas.local'] });

      for (const host of ['files.example', 'files.example:8443', 'nas.local:8787']) {
        const response = await send(app, '/api/health', { host });
        expect(response.status).toBe(200);
      }
      // The built-in names stay allowed.
      expect((await send(app, '/api/health', { host: 'localhost:8787' })).status).toBe(200);
    });

    it('allowedHosts に挙げていないホスト名は、挙げた名前に似ていても拒む', async () => {
      const { app, calls } = fakeApp({ allowedHosts: ['files.example'] });

      for (const host of ['evil.example', 'files.example.evil.example', 'xfiles.example', 'sub.files.example']) {
        await expectError(await send(app, filesUrl('docs'), { host }), 403, 'forbidden-host');
      }
      expectNoOperation(calls);
    });
  });

  describe('Origin の検査', () => {
    it('Origin ヘッダーが無い要求は通し、Access-Control-Allow-Origin を付けない', async () => {
      const { app } = fakeApp();

      const response = await send(app, '/api/health');

      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    });

    it.each([
      ['http://localhost'],
      ['http://localhost:5173'],
      ['http://127.0.0.1'],
      ['http://127.0.0.1:3000'],
      ['http://[::1]'],
      ['http://[::1]:8080'],
    ])('Origin が %s の要求を通し、その Origin を Access-Control-Allow-Origin に、Origin を Vary に付ける', async (origin) => {
      const { app } = fakeApp();

      const health = await send(app, '/api/health', { headers: { origin } });
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: 'ok' });
      expect(health.headers.get('access-control-allow-origin')).toBe(origin);
      expect(varyNames(health)).toContain('origin');

      const files = await send(app, filesUrl('docs'), { headers: { origin } });
      expect(files.status).toBe(200);
      expect(files.headers.get('access-control-allow-origin')).toBe(origin);
      expect(varyNames(files)).toContain('origin');
    });

    it.each([
      ['null'],
      ['https://evil.example'],
      ['http://evil.example'],
      ['http://localhost.evil.example'],
      ['http://localhost:5173.evil.example'],
      ['http://127.0.0.1.evil.example'],
      ['http://evil-localhost'],
      ['http://192.168.1.10:5173'],
      ['https://app.example'],
    ])('Origin が %s の要求には 403(forbidden-origin)を返し、操作を実行せず、Access-Control-Allow-Origin を付けない', async (origin) => {
      const { app, calls } = fakeApp();

      for (const target of ['/api/health', filesUrl('docs'), '/api/nope']) {
        const response = await send(app, target, { headers: { origin } });
        await expectError(response, 403, 'forbidden-origin');
        expect(response.headers.get('access-control-allow-origin')).toBeNull();
      }
      expectNoOperation(calls);
    });

    it('allowedOrigins と完全一致する Origin を通し、その Origin を Access-Control-Allow-Origin に付ける', async () => {
      const { app } = fakeApp({
        allowedOrigins: ['https://app.example', 'https://other.example:8443'],
      });

      for (const origin of ['https://app.example', 'https://other.example:8443']) {
        const response = await send(app, filesUrl('docs'), { headers: { origin } });
        expect(response.status).toBe(200);
        expect(response.headers.get('access-control-allow-origin')).toBe(origin);
        expect(varyNames(response)).toContain('origin');
      }
      // The built-in local origins stay allowed.
      const local = await send(app, '/api/health', { headers: { origin: 'http://localhost:5173' } });
      expect(local.status).toBe(200);
      expect(local.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    });

    it('allowedOrigins と完全一致しない Origin は、似ていても拒む', async () => {
      const { app, calls } = fakeApp({ allowedOrigins: ['https://app.example'] });

      for (const origin of [
        'http://app.example',
        'https://app.example:8443',
        'https://app.example.evil.example',
        'https://sub.app.example',
        'https://xapp.example',
        'null',
      ]) {
        const response = await send(app, filesUrl('docs'), { headers: { origin } });
        await expectError(response, 403, 'forbidden-origin');
        expect(response.headers.get('access-control-allow-origin')).toBeNull();
      }
      expectNoOperation(calls);
    });
  });

  describe('OPTIONS の事前確認', () => {
    it.each([['http://localhost:5173'], ['https://app.example']])(
      '許した Origin(%s)には 204 と Access-Control-Allow-Origin・-Methods・-Headers を返す',
      async (origin) => {
        const { app, calls } = fakeApp({ allowedOrigins: ['https://app.example'] });

        const response = await send(app, filesUrl('docs'), {
          method: 'OPTIONS',
          headers: {
            origin,
            'access-control-request-method': 'GET',
            'access-control-request-headers': 'content-type',
          },
        });

        expect(response.status).toBe(204);
        expect(response.headers.get('access-control-allow-origin')).toBe(origin);
        const methods = (response.headers.get('access-control-allow-methods') ?? '')
          .split(',')
          .map((method) => method.trim().toUpperCase());
        expect(methods).toContain('GET');
        expect((response.headers.get('access-control-allow-headers') ?? '').trim()).not.toBe('');
        expect(await response.text()).toBe('');
        expectNoOperation(calls);
      },
    );

    it.each([['https://evil.example'], ['null'], ['http://localhost.evil.example']])(
      '許していない Origin(%s)には 403(forbidden-origin)を返し、Access-Control-Allow-Origin を付けない',
      async (origin) => {
        const { app, calls } = fakeApp({ allowedOrigins: ['https://app.example'] });

        const response = await send(app, filesUrl('docs'), {
          method: 'OPTIONS',
          headers: { origin, 'access-control-request-method': 'GET' },
        });

        await expectError(response, 403, 'forbidden-origin');
        expect(response.headers.get('access-control-allow-origin')).toBeNull();
        expectNoOperation(calls);
      },
    );

    it('許していない Host からの事前確認には 403(forbidden-host)を返す', async () => {
      const { app, calls } = fakeApp();

      const response = await send(app, filesUrl('docs'), {
        method: 'OPTIONS',
        host: 'evil.example',
        headers: { 'access-control-request-method': 'GET' },
      });

      await expectError(response, 403, 'forbidden-host');
      expectNoOperation(calls);
    });
  });

  describe('エラーの応答の形', () => {
    it('どのエラーも { error: { code, message } } の形で、Content-Type は application/json', async () => {
      const { app } = await realApp();
      const failing = createApp({
        source: fakeSource(() => Promise.reject(new Error(SECRET_MESSAGE))).source,
      });

      const cases: ReadonlyArray<readonly [Response, number, string]> = [
        [await send(app, filesUrl('../x')), 400, 'outside-root'],
        [await send(app, filesUrl('nope')), 404, 'not-found'],
        [await send(app, '/api/nope'), 404, 'not-found'],
        [await send(app, '/api/health', { host: 'evil.example' }), 403, 'forbidden-host'],
        [
          await send(app, '/api/health', { headers: { origin: 'https://evil.example' } }),
          403,
          'forbidden-origin',
        ],
        [await send(failing, '/api/files'), 500, 'internal'],
      ];

      for (const [response, status, code] of cases) {
        const text = await expectError(response, status, code);
        const body = JSON.parse(text) as Record<string, unknown>;
        expect(Object.keys(body)).toEqual(['error']);
        expect(Object.keys(body['error'] as object).sort()).toEqual(['code', 'message']);
      }
    });
  });

  describe('原本を書き換えない', () => {
    it('F-001/AC-1 成功・拒否・失敗の要求を一通り送っても、原本の内容・更新時刻・ファイルの一覧が変わらない', async () => {
      const before = snapshot(tempRoot);
      expect(before.filter((item) => item.kind === 'file').length).toBe(4);
      const { app } = await realApp();

      const targets = [
        '/api/health',
        '/api/files',
        filesUrl('docs'),
        filesUrl('docs/deep'),
        filesUrl('readme.txt'),
        filesUrl('nope'),
        filesUrl('new-dir/new-file.txt'),
        filesUrl('../outside'),
        filesUrl('../outside/secret.txt'),
        '/api/nope',
      ];
      for (const target of targets) {
        await send(app, target);
      }
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        for (const target of [filesUrl('readme.txt'), filesUrl('docs'), filesUrl('created-by-request.txt')]) {
          await send(app, target, { method });
        }
      }
      await send(app, '/api/files', { host: 'evil.example' });
      await send(app, '/api/files', { headers: { origin: 'https://evil.example' } });

      expect(snapshot(tempRoot)).toEqual(before);
    });
  });
});
