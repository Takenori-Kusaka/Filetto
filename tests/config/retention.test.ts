import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ENV_TRASH_RETENTION_DAYS,
  ENV_TRASH_SWEEP_INTERVAL_MINUTES,
  RetentionConfigError,
  checkRetentionStartup,
  loadRetentionConfig,
} from '../../src/config/retention.js';

type Env = Readonly<Record<string, string | undefined>>;

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const BUNDLED_DEFAULTS = path.join(REPO_ROOT, 'config', 'defaults.json');
const DAYS = 'FILETTO_TRASH_RETENTION_DAYS';
const INTERVAL = 'FILETTO_TRASH_SWEEP_INTERVAL_MINUTES';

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
  expect(error).toBeInstanceOf(Error);
  expect((error as RetentionConfigError).variable).toBe(variable);
  return error as RetentionConfigError;
}

/** Every .ts file below `root` (absolute paths). */
function typeScriptFilesUnder(root: string): string[] {
  const found: string[] = [];
  function walk(directory: string): void {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, dirent.name);
      if (dirent.isDirectory()) walk(absolute);
      else if (dirent.name.endsWith('.ts')) found.push(absolute);
    }
  }
  walk(root);
  return found.sort();
}

function linesWithThirty(file: string): string[] {
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line, index) => `${path.relative(REPO_ROOT, file)}:${index + 1}: ${line}`)
    .filter((line) => /\b30\b/.test(line.slice(line.indexOf(': ') + 2)));
}

function recordingStderr(): { write(text: string): unknown; readonly chunks: string[] } {
  const chunks: string[] = [];
  return {
    chunks,
    write(text: string): unknown {
      chunks.push(text);
      return true;
    },
  };
}

describe('保持期間の設定の読み取り(loadRetentionConfig・checkRetentionStartup)', () => {
  let tempRoot: string;
  let defaultsPath: string;

  /** Writes a defaults file in the temporary directory and returns its path. */
  function writeDefaults(values: Record<string, unknown>, name = 'defaults.json'): string {
    const file = path.join(tempRoot, name);
    fs.writeFileSync(file, JSON.stringify(values));
    return file;
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-retention-')));
    defaultsPath = writeDefaults({ [DAYS]: '45', [INTERVAL]: '20' });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[1] 日数', () => {
    it.each([
      ['7', 7],
      ['1', 1],
      ['365', 365],
      ['3650', 3650],
    ] as ReadonlyArray<readonly [string, number]>)(
      'F-001/AC-8 FILETTO_TRASH_RETENTION_DAYS が %j なら、retention は { kind: days, days: %d }',
      (value, days) => {
        const config = loadRetentionConfig({ [DAYS]: value }, { defaultsPath });

        expect(config.retention).toEqual({ kind: 'days', days });
      },
    );

    it('F-001/AC-8 前後の空白(" 7 ")は取り除いて、7 日として読む', () => {
      const config = loadRetentionConfig({ [DAYS]: ' 7 ' }, { defaultsPath });

      expect(config.retention).toEqual({ kind: 'days', days: 7 });
    });
  });

  describe('[2] 同梱の既定値', () => {
    it('F-001/AC-8 環境変数が未設定で defaultsPath も渡さないとき、retention は { kind: days, days: 30 }', () => {
      const config = loadRetentionConfig({});

      expect(config.retention).toEqual({ kind: 'days', days: 30 });
    });

    it('F-001/AC-8 同梱の config/defaults.json は JSON で、FILETTO_TRASH_RETENTION_DAYS の値が文字列 "30"', () => {
      const parsed = JSON.parse(fs.readFileSync(BUNDLED_DEFAULTS, 'utf8')) as Record<string, unknown>;

      expect(parsed[DAYS]).toBe('30');
    });
  });

  describe('[3] 既定値はファイルから来る', () => {
    it.each([
      ['キーが無い', {}],
      ['undefined', { [DAYS]: undefined }],
      ['空文字', { [DAYS]: '' }],
    ] as ReadonlyArray<readonly [string, Env]>)(
      'F-001/AC-8 F-001/AC-10 既定値のファイルの値を "14" にすると、環境変数が未設定(%s)のとき days は 14',
      (_label, env) => {
        const file = writeDefaults({ [DAYS]: '14', [INTERVAL]: '20' }, 'fourteen.json');

        const config = loadRetentionConfig(env, { defaultsPath: file });

        expect(config.retention).toEqual({ kind: 'days', days: 14 });
      },
    );

    it('F-001/AC-8 F-001/AC-10 環境変数が設定されていれば、既定値のファイルの値より環境変数が優先される', () => {
      const file = writeDefaults({ [DAYS]: '14', [INTERVAL]: '20' }, 'fourteen.json');

      const config = loadRetentionConfig({ [DAYS]: '7' }, { defaultsPath: file });

      expect(config.retention).toEqual({ kind: 'days', days: 7 });
    });
  });

  describe('[4] ソースコードに既定の日数を持たない', () => {
    it('F-001/AC-10 src/config/retention.ts に、数値のリテラル 30 を含む行が無い', () => {
      const file = path.join(REPO_ROOT, 'src', 'config', 'retention.ts');

      expect(fs.statSync(file).isFile()).toBe(true);
      expect(linesWithThirty(file)).toEqual([]);
    });

    it('F-001/AC-10 src/trash/ の下の .ts に、数値のリテラル 30 を含む行が無い', () => {
      const files = typeScriptFilesUnder(path.join(REPO_ROOT, 'src', 'trash'));

      // The check is not vacuous: the directory holds source files.
      expect(files.length).toBeGreaterThan(0);
      expect(files.flatMap((file) => linesWithThirty(file))).toEqual([]);
    });
  });

  describe('[5] 無期限', () => {
    it.each([['unlimited'], ['Unlimited'], ['UNLIMITED']])(
      'F-001/AC-9 値が %j なら、retention は { kind: unlimited }',
      (value) => {
        const config = loadRetentionConfig({ [DAYS]: value }, { defaultsPath });

        expect(config.retention).toEqual({ kind: 'unlimited' });
      },
    );

    it('F-001/AC-9 既定値のファイルの値が "unlimited" で環境変数が未設定のとき、retention は { kind: unlimited }', () => {
      const file = writeDefaults({ [DAYS]: 'unlimited', [INTERVAL]: '20' }, 'unlimited.json');

      const config = loadRetentionConfig({}, { defaultsPath: file });

      expect(config.retention).toEqual({ kind: 'unlimited' });
    });
  });

  describe('[6] 解釈できない値', () => {
    it.each([
      ['0'],
      ['-1'],
      ['1.5'],
      ['abc'],
      ['30days'],
      ['7 8'],
      ['\u0661\u0662'],
      ['1e3'],
      ['0x10'],
      ['+5'],
    ])(
      'F-001/AC-30 値が %j のとき RetentionConfigError を投げ、variable は FILETTO_TRASH_RETENTION_DAYS、value は受け取った値',
      (value) => {
        const error = catchError(() => loadRetentionConfig({ [DAYS]: value }));

        const typed = expectRetentionError(error, DAYS);
        expect(typed.value).toBe(value);
      },
    );
  });

  describe('[7] 起動時の検査', () => {
    it.each([['0'], ['abc'], ['30days'], ['1.5']])(
      'F-001/AC-30 値が %j のとき、{ ok: false, exitCode } を返し、stderr へ環境変数の名前と「解釈できない」を書く',
      (value) => {
        const stderr = recordingStderr();

        const result = checkRetentionStartup({ [DAYS]: value }, stderr, { defaultsPath });

        expect(result.ok).toBe(false);
        if (result.ok) throw new Error('unreachable');
        expect(Number.isInteger(result.exitCode)).toBe(true);
        expect(result.exitCode).not.toBe(0);
        const written = stderr.chunks.join('');
        expect(written).toContain('FILETTO_TRASH_RETENTION_DAYS');
        expect(written).toContain('解釈できない');
      },
    );

    it.each([
      ['日数', { [DAYS]: '7' }, { kind: 'days', days: 7 }],
      ['無期限', { [DAYS]: 'unlimited' }, { kind: 'unlimited' }],
      ['未設定', {}, { kind: 'days', days: 45 }],
    ] as ReadonlyArray<readonly [string, Env, unknown]>)(
      'F-001/AC-30 解釈できるとき(%s)は { ok: true, config } を返し、stderr.write を呼ばない',
      (_label, env, retention) => {
        const stderr = recordingStderr();

        const result = checkRetentionStartup(env, stderr, { defaultsPath });

        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error('unreachable');
        expect(result.config.retention).toEqual(retention);
        expect(result.config).toEqual(loadRetentionConfig(env, { defaultsPath }));
        expect(stderr.chunks).toEqual([]);
      },
    );
  });

  describe('[8] 既定値のファイルが使えない', () => {
    it('F-001/AC-30 既定値のファイルが無く、環境変数が未設定のとき、RetentionConfigError(variable は FILETTO_TRASH_RETENTION_DAYS)', () => {
      const missing = path.join(tempRoot, 'no-such-defaults.json');

      const error = catchError(() => loadRetentionConfig({}, { defaultsPath: missing }));

      expectRetentionError(error, DAYS);
    });

    it('F-001/AC-30 既定値のファイルが JSON として読めず、環境変数が未設定のとき、RetentionConfigError(variable は FILETTO_TRASH_RETENTION_DAYS)', () => {
      const broken = path.join(tempRoot, 'broken.json');
      fs.writeFileSync(broken, '{ "FILETTO_TRASH_RETENTION_DAYS": "30", ');

      const error = catchError(() => loadRetentionConfig({}, { defaultsPath: broken }));

      expectRetentionError(error, DAYS);
    });

    it.each([['abc'], ['0'], ['1.5']])(
      'F-001/AC-30 既定値のファイルの値が %j で、環境変数が未設定のとき、RetentionConfigError(variable は FILETTO_TRASH_RETENTION_DAYS)',
      (value) => {
        const file = writeDefaults({ [DAYS]: value, [INTERVAL]: '20' }, 'uninterpretable.json');

        const error = catchError(() => loadRetentionConfig({}, { defaultsPath: file }));

        expectRetentionError(error, DAYS);
      },
    );

    it('F-001/AC-30 環境変数が設定されていて解釈できるなら、既定値のファイルが無くても読める', () => {
      const missing = path.join(tempRoot, 'no-such-defaults.json');

      // Both variables are set, so nothing has to come from the defaults file.
      const config = loadRetentionConfig({ [DAYS]: '7', [INTERVAL]: '15' }, { defaultsPath: missing });

      expect(config.retention).toEqual({ kind: 'days', days: 7 });
      expect(config.sweepIntervalMs).toBe(900000);
    });
  });

  describe('[9] 巡回の間隔', () => {
    it('Task-6 FILETTO_TRASH_SWEEP_INTERVAL_MINUTES が "15" なら、sweepIntervalMs は 900000', () => {
      const config = loadRetentionConfig({ [DAYS]: '7', [INTERVAL]: '15' }, { defaultsPath });

      expect(config.sweepIntervalMs).toBe(900000);
    });

    it.each([
      ['キーが無い', { [DAYS]: '7' }],
      ['undefined', { [DAYS]: '7', [INTERVAL]: undefined }],
      ['空文字', { [DAYS]: '7', [INTERVAL]: '' }],
    ] as ReadonlyArray<readonly [string, Env]>)(
      'Task-6 間隔が未設定(%s)なら、既定値のファイルの同じ名前の値("20" → 1200000)を使う',
      (_label, env) => {
        const config = loadRetentionConfig(env, { defaultsPath });

        expect(config.sweepIntervalMs).toBe(1200000);
      },
    );

    it('Task-6 同梱の config/defaults.json の間隔は正の整数の文字列で、未設定のときその値(分)が sweepIntervalMs になる', () => {
      const parsed = JSON.parse(fs.readFileSync(BUNDLED_DEFAULTS, 'utf8')) as Record<string, unknown>;
      const bundled = parsed[INTERVAL];

      expect(typeof bundled).toBe('string');
      expect(bundled as string).toMatch(/^[1-9][0-9]*$/);
      expect(loadRetentionConfig({}).sweepIntervalMs).toBe(Number(bundled) * 60 * 1000);
    });

    it.each([['0'], ['-5'], ['abc'], ['1.5']])(
      'Task-6 間隔が %j のとき RetentionConfigError を投げ、variable は FILETTO_TRASH_SWEEP_INTERVAL_MINUTES',
      (value) => {
        const error = catchError(() => loadRetentionConfig({ [DAYS]: '7', [INTERVAL]: value }, { defaultsPath }));

        expectRetentionError(error, INTERVAL);
      },
    );
  });

  describe('[10] 環境変数の名前', () => {
    it('Task-6 ENV_TRASH_RETENTION_DAYS は FILETTO_TRASH_RETENTION_DAYS', () => {
      expect(ENV_TRASH_RETENTION_DAYS).toBe('FILETTO_TRASH_RETENTION_DAYS');
    });

    it('Task-6 ENV_TRASH_SWEEP_INTERVAL_MINUTES は FILETTO_TRASH_SWEEP_INTERVAL_MINUTES', () => {
      expect(ENV_TRASH_SWEEP_INTERVAL_MINUTES).toBe('FILETTO_TRASH_SWEEP_INTERVAL_MINUTES');
    });
  });
});
