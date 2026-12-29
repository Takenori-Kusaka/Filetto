// 画面に同梱した第三者の部品の条文(assets/licenses.txt)を、画面と同じサーバーから読めること(F-005 基準 12)。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

const LICENSES = 'pdfjs-dist 1.2.3\n\n© 2026 Université — 利用の許諾\n';

describe('条文のファイルの配信', () => {
  let temp: string;
  let uiDir: string;
  let source: SourceRoot;

  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-ui-licenses-'));
    const sourceDir = path.join(temp, 'source');
    uiDir = path.join(temp, 'ui');
    fs.mkdirSync(sourceDir);
    fs.mkdirSync(path.join(uiDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html><title>Filetto</title>');
    fs.writeFileSync(path.join(uiDir, 'assets', 'licenses.txt'), LICENSES);
    source = await openSourceRoot(sourceDir);
  });

  afterEach(() => {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each([
    ['', '/assets/licenses.txt'],
    ['/x', '/x/assets/licenses.txt'],
  ])('F-005/AC-12 ベースパス %j の下の GET %s は 200・text/plain; charset=utf-8・no-cache で、本文はそのファイル', async (basePath, target) => {
    const app = createApp({ source, uiDir, basePath });

    const response = await app.request(target, { method: 'GET', headers: { host: '127.0.0.1:8787' } });

    expect(response.status).toBe(200);
    expect((response.headers.get('content-type') ?? '').toLowerCase()).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toBe(LICENSES);
  });
});
