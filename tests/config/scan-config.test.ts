import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENV_SCAN_INTERVAL_SECONDS, loadScanConfig, ScanConfigError } from '../../src/config/scan.js';

const INTERVAL = 'FILETTO_SCAN_INTERVAL_SECONDS';

describe('原本の走査の間隔の設定(loadScanConfig)', () => {
  let tempRoot: string;
  let defaultsPath: string;

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-scan-config-')));
    defaultsPath = path.join(tempRoot, 'defaults.json');
    fs.writeFileSync(defaultsPath, JSON.stringify({ [INTERVAL]: '120' }));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('F-002/AC-42 環境変数の名前は FILETTO_SCAN_INTERVAL_SECONDS', () => {
    expect(ENV_SCAN_INTERVAL_SECONDS).toBe(INTERVAL);
  });

  it('F-002/AC-42 未設定なら、同梱の既定値の 60 秒(60000 ミリ秒)', () => {
    expect(loadScanConfig({}).intervalMs).toBe(60_000);
  });

  it('F-002/AC-42 未設定なら、defaultsPath のファイルの値を使う', () => {
    expect(loadScanConfig({}, { defaultsPath }).intervalMs).toBe(120_000);
  });

  it.each([
    ['1', 1000],
    ['15', 15_000],
  ])('F-002/AC-42 環境変数の値 %j(秒)は %d ミリ秒になり、既定値より優先される', (value, expected) => {
    expect(loadScanConfig({ [INTERVAL]: value }, { defaultsPath }).intervalMs).toBe(expected);
  });

  it.each([['0'], ['-5'], ['1.5'], ['abc'], ['60s']])(
    'F-002/AC-42 解釈できない値 %j は ScanConfigError で、message は環境変数の名前を含む',
    (value) => {
      let thrown: unknown;
      try {
        loadScanConfig({ [INTERVAL]: value }, { defaultsPath });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(ScanConfigError);
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(INTERVAL);
    },
  );
});
