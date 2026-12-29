// ブラウザでの試験の土台。利用者のアプリに当たるページを Vite でまとめ、実物の Filetto のサーバーを
// 逆プロキシの形(同じオリジンの /filetto の下)でつないで配る(ADR-0007 決定3 の本線の構成)。
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { build } from 'vite';
import type { PluginOption } from 'vite';
import { start } from '../../src/server/index.js';
import type { StartOptions } from '../../src/server/index.js';

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** hostDir(index.html を持つディレクトリ)を Vite でまとめ、出力のディレクトリを返す */
export async function buildHost(hostDir: string, plugins: PluginOption[] = []): Promise<string> {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-e2e-site-'));
  await build({ root: hostDir, configFile: false, logLevel: 'silent', base: './', plugins, build: { outDir, emptyOutDir: true } });
  return outDir;
}

export interface Stack {
  /** 利用者のアプリのオリジン(ページと、/filetto の下の REST API の両方をここから配る) */
  readonly origin: string;
  /** REST API のベースパス(利用者のアプリから見た Filetto の場所) */
  readonly basePath: '/filetto';
  /** Filetto のサーバーそのもののオリジン(逆プロキシを挟まずに、サーバーが配る画面を直接開くとき) */
  readonly apiOrigin: string;
  /** 原本ディレクトリ(試験がファイルを置く・確かめる) */
  readonly sourceDir: string;
  readonly trashDir: string;
  /** Filetto のサーバーが標準エラー出力へ出した行 */
  readonly stderr: string[];
  close(): Promise<void>;
}

/**
 * siteDir の静的なファイルを配り、/filetto の下を Filetto のサーバーへ転送する。
 * files は、原本ディレクトリへ先に置くファイル(相対パス → 内容)。env は、Filetto のサーバーへ足す環境変数。
 * ingestion は、文書の取り込みの設定(省略すると、取り込みを行わない)
 */
export async function startStack(options: {
  siteDir: string;
  files?: Readonly<Record<string, string | Uint8Array>>;
  env?: Readonly<Record<string, string>>;
  ingestion?: StartOptions['ingestion'];
}): Promise<Stack> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-e2e-')));
  const sourceDir = path.join(root, 'source');
  const trashDir = path.join(root, 'trash');
  fs.mkdirSync(sourceDir);
  for (const [relative, content] of Object.entries(options.files ?? {})) {
    const target = path.join(sourceDir, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const stderr: string[] = [];
  const apiPort = await freePort();
  const started = await start({
    env: {
      FILETTO_SOURCE_PATH: sourceDir,
      FILETTO_LORE_PATH: path.join(root, 'lore'),
      FILETTO_TRASH_PATH: trashDir,
      FILETTO_DERIVED_PATH: path.join(root, 'derived'),
      FILETTO_PORT: String(apiPort),
      ...(options.env ?? {}),
    },
    stderr: { write: (text: string) => stderr.push(text) },
    ingestion: options.ingestion ?? false,
  });
  if (!started.ok) throw new Error(`Filetto のサーバーを起動できません(終了コード ${started.exitCode}): ${stderr.join('')}`);

  const siteDir = path.resolve(options.siteDir);
  const site = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/filetto' || url.pathname.startsWith('/filetto/')) {
      // 逆プロキシ: 接頭辞を外し、Host を転送先に合わせて、Filetto のサーバーへ渡す
      const upstream = http.request(
        {
          host: '127.0.0.1',
          port: apiPort,
          method: request.method,
          path: `${url.pathname.slice('/filetto'.length) || '/'}${url.search}`,
          headers: { ...request.headers, host: `127.0.0.1:${apiPort}` },
        },
        (answer) => {
          response.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(response);
        },
      );
      upstream.once('error', () => {
        response.writeHead(502).end();
      });
      request.pipe(upstream);
      return;
    }
    const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    const file = path.resolve(siteDir, relative);
    if (!file.startsWith(siteDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(response);
  });
  const sitePort = await freePort();
  await new Promise<void>((resolve) => site.listen(sitePort, '127.0.0.1', resolve));

  return {
    origin: `http://127.0.0.1:${sitePort}`,
    basePath: '/filetto',
    apiOrigin: `http://127.0.0.1:${apiPort}`,
    sourceDir,
    trashDir,
    stderr,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        site.close(() => resolve());
        site.closeAllConnections();
      });
      await started.running.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
