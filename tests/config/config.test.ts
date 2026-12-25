import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, checkStartup, loadConfig } from '../../src/config/index.js';

const VARIABLE = 'FILETTO_LORE_PATH';

class StderrSpy {
  readonly chunks: string[] = [];
  write(text: string): boolean {
    this.chunks.push(text);
    return true;
  }
  get text(): string {
    return this.chunks.join('');
  }
}

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

describe('設定の読み取り', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-'));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('F-001/AC-18 環境変数 FILETTO_LORE_PATH の値が、そのまま保管パスになる(2 通りの値)', () => {
    const first = path.join(tempRoot, 'lore-one');
    const second = path.join(tempRoot, 'another', 'lore two');

    expect(loadConfig({ [VARIABLE]: first }).loreStoragePath).toBe(first);
    expect(loadConfig({ [VARIABLE]: second }).loreStoragePath).toBe(second);
  });

  it('F-001/AC-18 渡した環境変数だけを読む(ほかの変数や process.env の値を使わない)', () => {
    const given = path.join(tempRoot, 'given');
    const ambient = path.join(tempRoot, 'ambient');
    const saved = process.env[VARIABLE];
    process.env[VARIABLE] = ambient;
    try {
      const config = loadConfig({ [VARIABLE]: given, OTHER_PATH: path.join(tempRoot, 'other') });
      expect(config.loreStoragePath).toBe(given);
    } finally {
      if (saved === undefined) {
        delete process.env[VARIABLE];
      } else {
        process.env[VARIABLE] = saved;
      }
    }
  });

  it('F-001/AC-18 checkStartup も、環境変数の値を保管パスとして返す(2 通りの値)', () => {
    for (const value of [path.join(tempRoot, 'start-a'), path.join(tempRoot, 'start-b')]) {
      const stderr = new StderrSpy();
      const result = checkStartup({ [VARIABLE]: value }, stderr);
      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error('checkStartup must succeed');
      }
      expect(result.config.loreStoragePath).toBe(value);
    }
  });

  const missingCases: ReadonlyArray<readonly [string, Readonly<Record<string, string | undefined>>]> = [
    ['変数が無い', {}],
    ['値が undefined', { [VARIABLE]: undefined }],
    ['値が空文字', { [VARIABLE]: '' }],
    ['ほかの変数だけがある', { FILETTO_OTHER: 'x', LORE_PATH: 'C:/somewhere' }],
  ];

  it.each(missingCases)(
    'F-001/AC-19 保管パスが設定されていないと loadConfig は ConfigError を投げ、足りない変数の名前を持つ: %s',
    (_name, env) => {
      const error = catchError(() => loadConfig(env));
      expect(error).toBeInstanceOf(ConfigError);
      expect(error).toBeInstanceOf(Error);
      expect((error as ConfigError).missing).toContain(VARIABLE);
    },
  );

  it.each(missingCases)(
    'F-001/AC-19 保管パスが設定されていないと checkStartup は起動を中止させ、不足を標準エラー出力へ書く: %s',
    (_name, env) => {
      const stderr = new StderrSpy();

      const result = checkStartup(env, stderr);

      expect(result.ok).toBe(false);
      if (result.ok) {
        throw new Error('checkStartup must not succeed');
      }
      expect(Number.isInteger(result.exitCode)).toBe(true);
      expect(result.exitCode).not.toBe(0);
      expect('config' in result).toBe(false);

      expect(stderr.chunks.length).toBeGreaterThanOrEqual(1);
      expect(stderr.text).toContain(VARIABLE);
      expect(stderr.text.trim().length).toBeGreaterThan(0);
    },
  );

  it('F-001/AC-19 保管パスが設定されていない状態で、process.env の値で補って起動しない', () => {
    const saved = process.env[VARIABLE];
    process.env[VARIABLE] = path.join(tempRoot, 'ambient');
    try {
      const stderr = new StderrSpy();
      const result = checkStartup({}, stderr);
      expect(result.ok).toBe(false);
      expect(stderr.text).toContain(VARIABLE);
      expect(() => loadConfig({})).toThrow(ConfigError);
    } finally {
      if (saved === undefined) {
        delete process.env[VARIABLE];
      } else {
        process.env[VARIABLE] = saved;
      }
    }
  });

  it('F-001/AC-19 保管パスが設定されていれば checkStartup は ok: true を返す', () => {
    const value = path.join(tempRoot, 'configured');
    const stderr = new StderrSpy();
    const result = checkStartup({ [VARIABLE]: value }, stderr);
    expect(result).toEqual({ ok: true, config: { loreStoragePath: value } });
  });
});
