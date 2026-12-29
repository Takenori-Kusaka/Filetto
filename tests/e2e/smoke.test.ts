// ブラウザでの試験の土台の確認。3 つのブラウザを実際に起動し、起動したサーバーへ到達できることを確かめる。
// これが落ちるときは、ブラウザの取得(npx playwright install)か、待ち受けの側に問題がある。
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import type { BrowserType } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

const BROWSERS: readonly (readonly [string, BrowserType])[] = [
  ['chromium', chromium],
  ['firefox', firefox],
  ['webkit', webkit],
];

function freePort(): Promise<number> {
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

describe('ブラウザでの試験の土台', () => {
  let root: string;
  let running: Running;
  let origin: string;

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-e2e-')));
    fs.mkdirSync(path.join(root, 'source'));
    const port = await freePort();
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: path.join(root, 'source'),
        FILETTO_LORE_PATH: path.join(root, 'lore'),
        FILETTO_TRASH_PATH: path.join(root, 'trash'),
        FILETTO_DERIVED_PATH: path.join(root, 'derived'),
        FILETTO_PORT: String(port),
      },
      stderr: { write: () => true },
      ingestion: false,
    });
    if (!result.ok) throw new Error(`サーバーを起動できません(終了コード ${result.exitCode})`);
    running = result.running;
    origin = `http://127.0.0.1:${port}`;
  }, 60_000);

  afterAll(async () => {
    await running?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }, 60_000);

  it.each(BROWSERS)('F-004/AC-29 %s を起動し、サーバーの応答を読める', async (_name, browserType) => {
    const browser = await browserType.launch();
    try {
      const page = await browser.newPage();
      const response = await page.goto(`${origin}/api/health`);
      expect(response?.status()).toBe(200);
      expect(await page.textContent('body')).toContain('"status":"ok"');
    } finally {
      await browser.close();
    }
  }, 60_000);
});
