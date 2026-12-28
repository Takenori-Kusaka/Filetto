import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENV_DERIVED_PATH, loadDerivedConfig } from '../../src/config/derived.js';
import { ConfigError } from '../../src/config/index.js';

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

function expectConfigError(call: () => unknown): void {
  const error = catchError(call);
  expect(error).toBeInstanceOf(ConfigError);
  expect((error as ConfigError).message).toContain('FILETTO_DERIVED_PATH');
}

describe('派生物の置き場の設定の読み取り(loadDerivedConfig)', () => {
  let tempRoot: string;
  let sourcePath: string;

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-derived-config-')));
    sourcePath = path.join(tempRoot, 'source');
    fs.mkdirSync(sourcePath);
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('正しい値', () => {
    it('F-002/AC-36 環境変数の名前 ENV_DERIVED_PATH は FILETTO_DERIVED_PATH', () => {
      expect(ENV_DERIVED_PATH).toBe('FILETTO_DERIVED_PATH');
    });

    it('F-002/AC-36 原本ディレクトリの外の絶対パスなら、その絶対パスを返す', () => {
      const derivedPath = path.join(tempRoot, 'derived');

      const config = loadDerivedConfig({ FILETTO_DERIVED_PATH: derivedPath }, { sourcePath });

      expect(config.derivedPath).toBe(path.resolve(derivedPath));
    });

    it('F-002/AC-36 相対パスの入力は絶対パスへ直す', () => {
      const relative = path.join('filetto-zzq-relative-derived', 'store');

      const config = loadDerivedConfig({ FILETTO_DERIVED_PATH: relative }, { sourcePath });

      expect(path.isAbsolute(config.derivedPath)).toBe(true);
      expect(config.derivedPath).toBe(path.resolve(relative));
    });

    it('F-002/AC-36 原本の隣で、名前が原本の名前で始まるディレクトリ(<原本>-derived)は受け付ける', () => {
      const sibling = `${sourcePath}-derived`;

      const config = loadDerivedConfig({ FILETTO_DERIVED_PATH: sibling }, { sourcePath });

      expect(config.derivedPath).toBe(path.resolve(sibling));
    });
  });

  describe('未設定', () => {
    it.each([
      ['キーが無い', {}],
      ['undefined', { FILETTO_DERIVED_PATH: undefined }],
      ['空文字', { FILETTO_DERIVED_PATH: '' }],
    ] as ReadonlyArray<readonly [string, Readonly<Record<string, string | undefined>>]>)(
      'F-002/AC-36 未設定・空文字(%s)のとき、FILETTO_DERIVED_PATH を含む ConfigError を投げる',
      (_label, env) => {
        expectConfigError(() => loadDerivedConfig(env, { sourcePath }));
      },
    );
  });

  describe('原本ディレクトリと同じ・その中', () => {
    // Joined by hand: path.join would normalize the trailing separator and the `..` away.
    const sep = path.sep;

    it.each([
      ['<原本>', (source: string): string => source],
      ['<原本>/', (source: string): string => `${source}${sep}`],
      ['<原本>/x/..', (source: string): string => `${source}${sep}x${sep}..`],
      ['<原本>/../source', (source: string): string => `${source}${sep}..${sep}source`],
      ['<原本>/x', (source: string): string => `${source}${sep}x`],
      ['<原本>/x/', (source: string): string => `${source}${sep}x${sep}`],
      ['<原本>/a/x', (source: string): string => `${source}${sep}a${sep}x`],
      ['<原本>/a/../x', (source: string): string => `${source}${sep}a${sep}..${sep}x`],
      ['<原本>/../source/x', (source: string): string => `${source}${sep}..${sep}source${sep}x`],
      ['<原本>/..x(名前が .. で始まる、中のディレクトリ)', (source: string): string => `${source}${sep}..x`],
    ] as ReadonlyArray<readonly [string, (source: string) => string]>)(
      'F-002/AC-36 値が %s のとき、FILETTO_DERIVED_PATH を含む ConfigError を投げる',
      (_label, value) => {
        expectConfigError(() => loadDerivedConfig({ FILETTO_DERIVED_PATH: value(sourcePath) }, { sourcePath }));
      },
    );

    it('F-002/AC-36 sourcePath の末尾に区切りが在っても、その中を指す値は ConfigError', () => {
      expectConfigError(() =>
        loadDerivedConfig({ FILETTO_DERIVED_PATH: path.join(sourcePath, 'x') }, { sourcePath: `${sourcePath}${sep}` }),
      );
    });
  });

  describe('起動(start)', () => {
    // Wired to the startup entry point in Task-9.
    it.todo(
      'F-002/AC-36 FILETTO_DERIVED_PATH が原本の中を指すとき、start は { ok: false, exitCode: 78 } を返し、標準エラー出力に FILETTO_DERIVED_PATH を含む行を書き、原本ディレクトリの中に何も作らない',
    );
  });
});
