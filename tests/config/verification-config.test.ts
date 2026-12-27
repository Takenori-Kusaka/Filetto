import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RetentionConfigError } from '../../src/config/retention.js';
import { ENV_VERIFY_INTERVAL_MINUTES, loadVerificationConfig } from '../../src/config/verification.js';

type Env = Readonly<Record<string, string | undefined>>;

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const BUNDLED_DEFAULTS = path.join(REPO_ROOT, 'config', 'defaults.json');
const INTERVAL = 'FILETTO_VERIFY_INTERVAL_MINUTES';
const MINUTE_MS = 60 * 1000;

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

function expectRetentionError(error: unknown, variable: string): RetentionConfigError {
  expect(error).toBeInstanceOf(RetentionConfigError);
  expect((error as RetentionConfigError).variable).toBe(variable);
  return error as RetentionConfigError;
}

describe('保管領域の定期検証の間隔の設定(loadVerificationConfig)', () => {
  let tempRoot: string;
  let defaultsPath: string;

  /** Writes a defaults file in the temporary directory and returns its path. */
  function writeDefaults(values: Record<string, unknown>, name = 'defaults.json'): string {
    const file = path.join(tempRoot, name);
    fs.writeFileSync(file, JSON.stringify(values));
    return file;
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-verification-config-')));
    defaultsPath = writeDefaults({ [INTERVAL]: '120' });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[1] 間隔', () => {
    it('F-001/AC-20 FILETTO_VERIFY_INTERVAL_MINUTES が "15" なら、verifyIntervalMs は 900000', () => {
      const config = loadVerificationConfig({ [INTERVAL]: '15' }, { defaultsPath });

      expect(config.verifyIntervalMs).toBe(900000);
    });

    it.each([
      ['キーが無い', {}],
      ['undefined', { [INTERVAL]: undefined }],
    ] as ReadonlyArray<readonly [string, Env]>)(
      'F-001/AC-20 未設定(%s)なら、既定値のファイルの同じ名前の値("120" → 7200000)を使う',
      (_label, env) => {
        const config = loadVerificationConfig(env, { defaultsPath });

        expect(config.verifyIntervalMs).toBe(7200000);
      },
    );

    it('F-001/AC-20 環境変数が設定されていれば、既定値のファイルの値より環境変数が優先される', () => {
      const config = loadVerificationConfig({ [INTERVAL]: '15' }, { defaultsPath });

      expect(config.verifyIntervalMs).not.toBe(7200000);
      expect(config.verifyIntervalMs).toBe(900000);
    });

    it('F-001/AC-20 同梱の config/defaults.json の値は正の整数の文字列で、defaultsPath を渡さず未設定のとき、その値(分)が verifyIntervalMs になる', () => {
      const parsed = JSON.parse(fs.readFileSync(BUNDLED_DEFAULTS, 'utf8')) as Record<string, unknown>;
      const bundled = parsed[INTERVAL];

      expect(typeof bundled).toBe('string');
      expect(bundled as string).toMatch(/^[1-9][0-9]*$/);
      expect(loadVerificationConfig({}).verifyIntervalMs).toBe(Number(bundled) * MINUTE_MS);
    });
  });

  describe('[2] 解釈できない値', () => {
    it.each([['0'], ['-5'], ['abc'], ['1.5']])(
      'F-001/AC-20 値が %j のとき RetentionConfigError を投げ、variable は FILETTO_VERIFY_INTERVAL_MINUTES',
      (value) => {
        const error = catchError(() => loadVerificationConfig({ [INTERVAL]: value }, { defaultsPath }));

        expectRetentionError(error, INTERVAL);
      },
    );

    it('F-001/AC-20 環境変数が未設定で、既定値のファイルにも値が無いとき、RetentionConfigError(variable は FILETTO_VERIFY_INTERVAL_MINUTES)', () => {
      const file = writeDefaults(
        { FILETTO_TRASH_RETENTION_DAYS: '30', FILETTO_TRASH_SWEEP_INTERVAL_MINUTES: '60' },
        'without-verify.json',
      );

      const error = catchError(() => loadVerificationConfig({}, { defaultsPath: file }));

      expectRetentionError(error, INTERVAL);
    });
  });

  describe('[3] 環境変数の名前', () => {
    it('Task-15 ENV_VERIFY_INTERVAL_MINUTES は FILETTO_VERIFY_INTERVAL_MINUTES', () => {
      expect(ENV_VERIFY_INTERVAL_MINUTES).toBe('FILETTO_VERIFY_INTERVAL_MINUTES');
    });
  });
});
