import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureModelFiles, loadModelManifest } from '../../src/embed/index.js';
import type { ModelFiles, ModelManifest } from '../../src/embed/index.js';

const BASE_URL = 'https://models.invalid/zzq/resolve/0123/';
const NAME = 'zzq-model';
const ONNX = 'onnx/model.onnx';
const TOKENIZER = 'tokenizer.json';

const CONTENTS: Readonly<Record<string, string>> = {
  [ONNX]: 'the weights of a small fake model',
  [TOKENIZER]: '{"fake":"tokenizer"}',
};

const MANIFEST: ModelManifest = {
  name: NAME,
  baseUrl: BASE_URL,
  dimensions: 4,
  maximumTokens: 16,
  queryPrefix: '',
  passagePrefix: '',
  files: Object.entries(CONTENTS).map(([file, content]) => ({
    path: file,
    size: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex'),
  })),
};

type Reply = () => Response | Promise<Response>;

/** A fetch that serves CONTENTS, except for the paths in replies; it records every URL. */
function fakeFetch(replies: Readonly<Record<string, Reply>> = {}): { readonly fetch: (url: string) => Promise<Response>; readonly urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      const file = url.startsWith(BASE_URL) ? url.slice(BASE_URL.length) : url;
      const reply = replies[file];
      if (reply !== undefined) return reply();
      const content = CONTENTS[file];
      return content === undefined ? new Response('not found', { status: 404 }) : new Response(content);
    },
  };
}

const refuse = async (): Promise<Response> => {
  throw new TypeError('fetch failed');
};

/** Same length as the real content, different bytes. */
function altered(file: string): string {
  return 'X'.repeat((CONTENTS[file] as string).length);
}

/** Sends the first bytes of the content, then breaks the connection. */
function brokenBody(content: string): Response {
  let sent = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          controller.error(new Error('the connection was reset'));
          return;
        }
        sent = true;
        controller.enqueue(new TextEncoder().encode(content.slice(0, 5)));
      },
    }),
  );
}

function expectUnavailable(result: ModelFiles): void {
  expect(result.status).toBe('unavailable');
  if (result.status === 'unavailable') expect(result.message.trim()).not.toBe('');
}

describe('モデルのファイルをそろえる(ensureModelFiles)', () => {
  let tempRoot: string;
  let modelPath: string;

  const fileAt = (file: string): string => path.join(modelPath, NAME, ...file.split('/'));

  function place(file: string, content: string = CONTENTS[file] as string): void {
    fs.mkdirSync(path.dirname(fileAt(file)), { recursive: true });
    fs.writeFileSync(fileAt(file), content);
  }

  function expectAllPlaced(): void {
    for (const [file, content] of Object.entries(CONTENTS)) expect(fs.readFileSync(fileAt(file), 'utf8')).toBe(content);
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-model-files-')));
    modelPath = path.join(tempRoot, 'derived', 'models');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('取得', () => {
    it('F-002/AC-28 1 つも無ければ、全部を baseUrl + path から取得し、<modelPath>/<name>/ に置く', async () => {
      const { fetch, urls } = fakeFetch();

      const result = await ensureModelFiles({ modelPath, manifest: MANIFEST, fetch });

      expect(result.status).toBe('ready');
      if (result.status !== 'ready') return;
      expect(path.resolve(result.directory)).toBe(path.join(modelPath, NAME));
      expect([...result.downloaded].sort()).toEqual([ONNX, TOKENIZER].sort());
      expect([...urls].sort()).toEqual([`${BASE_URL}${ONNX}`, `${BASE_URL}${TOKENIZER}`].sort());
      expectAllPlaced();
    });

    it.each([[ONNX], [TOKENIZER]])('F-002/AC-28 %s だけが無ければ、それだけを取得する', async (missing) => {
      for (const file of Object.keys(CONTENTS)) if (file !== missing) place(file);
      const { fetch, urls } = fakeFetch();

      const result = await ensureModelFiles({ modelPath, manifest: MANIFEST, fetch });

      expect(result).toMatchObject({ status: 'ready', downloaded: [missing] });
      expect(urls).toEqual([`${BASE_URL}${missing}`]);
      expectAllPlaced();
    });

    it('F-002/AC-28 2 回目は 1 回も fetch を呼ばず、downloaded は空', async () => {
      await ensureModelFiles({ modelPath, manifest: MANIFEST, fetch: fakeFetch().fetch });
      const { fetch, urls } = fakeFetch();

      const result = await ensureModelFiles({ modelPath, manifest: MANIFEST, fetch });

      expect(result).toMatchObject({ status: 'ready', downloaded: [] });
      expect(urls).toEqual([]);
    });

    it('F-002/AC-28 あらかじめ全部置いてあれば、fetch が例外を投げる環境でも ready', async () => {
      for (const file of Object.keys(CONTENTS)) place(file);

      const result = await ensureModelFiles({ modelPath, manifest: MANIFEST, fetch: refuse });

      expect(result).toMatchObject({ status: 'ready', downloaded: [] });
    });

    it('F-002/AC-28 fetch を渡さなければ globalThis.fetch を使う', async () => {
      const { fetch, urls } = fakeFetch();
      vi.stubGlobal('fetch', (input: unknown) => fetch(String(input)));

      const result = await ensureModelFiles({ modelPath, manifest: MANIFEST });

      expect(result.status).toBe('ready');
      expect(urls).toHaveLength(2);
      expectAllPlaced();
    });
  });

  describe('取得の失敗', () => {
    const failures: ReadonlyArray<readonly [string, Reply]> = [
      ['大きさは同じで、ハッシュが違う', () => new Response(altered(ONNX))],
      ['大きさが違う(長い)', () => new Response(`${CONTENTS[ONNX]}!`)],
      ['大きさが違う(短い)', () => new Response((CONTENTS[ONNX] as string).slice(0, -1))],
      ['空の本文', () => new Response('')],
      ['HTTP 404', () => new Response('not found', { status: 404 })],
      ['本文は正しいが HTTP 404', () => new Response(CONTENTS[ONNX] as string, { status: 404 })],
      ['fetch が例外', refuse],
      ['途中で本文が切れる', () => brokenBody(CONTENTS[ONNX] as string)],
    ];

    it.each(failures)('F-002/AC-37 %s: unavailable になり、そのファイルを正しい名前で残さない', async (_label, reply) => {
      const result = await ensureModelFiles({ modelPath, manifest: MANIFEST, fetch: fakeFetch({ [ONNX]: reply }).fetch });

      expectUnavailable(result);
      expect(fs.existsSync(fileAt(ONNX))).toBe(false);
    });

    it.each(failures)('F-002/AC-37 %s: 次に正しい内容が取れれば ready になる', async (_label, reply) => {
      await ensureModelFiles({ modelPath, manifest: MANIFEST, fetch: fakeFetch({ [ONNX]: reply }).fetch });

      const result = await ensureModelFiles({ modelPath, manifest: MANIFEST, fetch: fakeFetch().fetch });

      expect(result.status).toBe('ready');
      expectAllPlaced();
    });

    it('F-002/AC-37 置き場を作れなくても、例外を投げず unavailable を返す', async () => {
      const blocked = path.join(tempRoot, 'a-file');
      fs.writeFileSync(blocked, 'not a directory');

      expectUnavailable(await ensureModelFiles({ modelPath: blocked, manifest: MANIFEST, fetch: fakeFetch().fetch }));
    });
  });

  describe('手元のファイルの照合', () => {
    it.each([
      ['大きさは同じ', altered(ONNX)],
      ['大きさも違う', 'short'],
    ])('F-002/AC-37 手元の内容が違えば(%s)、取得し直して正しい内容に置き換える', async (_label, content) => {
      place(TOKENIZER);
      place(ONNX, content);
      const { fetch, urls } = fakeFetch();

      const result = await ensureModelFiles({ modelPath, manifest: MANIFEST, fetch });

      expect(result).toMatchObject({ status: 'ready', downloaded: [ONNX] });
      expect(urls).toEqual([`${BASE_URL}${ONNX}`]);
      expectAllPlaced();
    });

    it('F-002/AC-37 手元の内容が違い、取得もできなければ unavailable', async () => {
      place(TOKENIZER);
      place(ONNX, altered(ONNX));

      expectUnavailable(await ensureModelFiles({ modelPath, manifest: MANIFEST, fetch: refuse }));
    });
  });
});

describe('同梱のモデルの一覧(loadModelManifest)', () => {
  it('F-002/AC-28 name・コミットまで決まった baseUrl・384 次元・各ファイルの sha256 を持つ', () => {
    const manifest = loadModelManifest();

    expect(manifest.name).toBe('bekko-embedding-v1-a8m');
    expect(manifest.baseUrl).toMatch(/^https:\/\/huggingface\.co\/.*\b[0-9a-f]{40}\b/);
    expect(manifest.dimensions).toBe(384);
    expect(manifest.files.length).toBeGreaterThan(0);
    for (const file of manifest.files) {
      expect(file.path).not.toBe('');
      expect(file.size).toBeGreaterThan(0);
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('F-002/AC-28 manifestPath を渡すと、そのファイルの embedding を読む', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-model-manifest-'));
    try {
      const manifestPath = path.join(directory, 'models.json');
      fs.writeFileSync(manifestPath, JSON.stringify({ embedding: MANIFEST }));

      expect(loadModelManifest(manifestPath)).toMatchObject(MANIFEST);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
