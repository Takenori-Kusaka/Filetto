import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config/index.js';
import {
  ENV_ALLOWED_HOSTS,
  ENV_ALLOWED_ORIGINS,
  ENV_HOST,
  ENV_PORT,
  ENV_SOURCE_PATH,
  loadServerConfig,
} from '../../src/config/server.js';

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

function withProcessEnv(name: string, value: string, run: () => void): void {
  const saved = process.env[name];
  process.env[name] = value;
  try {
    run();
  } finally {
    if (saved === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = saved;
    }
  }
}

describe('サーバーの設定の読み取り', () => {
  let tempRoot: string;
  let sourcePath: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-'));
    sourcePath = path.join(tempRoot, 'source');
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('環境変数の名前は FILETTO_ で始まる決まった名前', () => {
    expect(ENV_SOURCE_PATH).toBe('FILETTO_SOURCE_PATH');
    expect(ENV_HOST).toBe('FILETTO_HOST');
    expect(ENV_PORT).toBe('FILETTO_PORT');
    expect(ENV_ALLOWED_ORIGINS).toBe('FILETTO_ALLOWED_ORIGINS');
    expect(ENV_ALLOWED_HOSTS).toBe('FILETTO_ALLOWED_HOSTS');
  });

  it('原本のパスだけを設定すると、ほかは既定値になる(127.0.0.1・8787・空のリスト)', () => {
    const config = loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath });

    expect(config).toEqual({
      sourcePath,
      host: '127.0.0.1',
      port: 8787,
      allowedOrigins: [],
      allowedHosts: [],
      basePath: '',
    });
  });

  it('環境変数 FILETTO_SOURCE_PATH の値が、そのまま原本のパスになる(2 通りの値)', () => {
    const first = path.join(tempRoot, 'one');
    const second = path.join(tempRoot, 'another', 'source two');

    expect(loadServerConfig({ FILETTO_SOURCE_PATH: first }).sourcePath).toBe(first);
    expect(loadServerConfig({ FILETTO_SOURCE_PATH: second }).sourcePath).toBe(second);
  });

  it('すべての変数を設定すると、その値になる(ポートは数値)', () => {
    const config = loadServerConfig({
      FILETTO_SOURCE_PATH: sourcePath,
      FILETTO_HOST: '0.0.0.0',
      FILETTO_PORT: '3000',
      FILETTO_ALLOWED_ORIGINS: 'https://app.example,http://intra.example:8080',
      FILETTO_ALLOWED_HOSTS: 'files.example,nas.local',
    });

    expect(config).toEqual({
      sourcePath,
      host: '0.0.0.0',
      port: 3000,
      allowedOrigins: ['https://app.example', 'http://intra.example:8080'],
      allowedHosts: ['files.example', 'nas.local'],
      basePath: '',
    });
    expect(typeof config.port).toBe('number');
  });

  it('リストは前後の空白を除き、空の要素を捨てる', () => {
    const config = loadServerConfig({
      FILETTO_SOURCE_PATH: sourcePath,
      FILETTO_ALLOWED_ORIGINS: '  https://a.example , ,https://b.example,, ',
      FILETTO_ALLOWED_HOSTS: ' files.example ,\tnas.local,',
    });

    expect(config.allowedOrigins).toEqual(['https://a.example', 'https://b.example']);
    expect(config.allowedHosts).toEqual(['files.example', 'nas.local']);
  });

  it.each([
    ['空文字', ''],
    ['空白だけ', '   '],
    ['カンマだけ', ' , ,, '],
  ])('リストの値が %s なら、空のリストになる', (_label, value) => {
    const config = loadServerConfig({
      FILETTO_SOURCE_PATH: sourcePath,
      FILETTO_ALLOWED_ORIGINS: value,
      FILETTO_ALLOWED_HOSTS: value,
    });

    expect(config.allowedOrigins).toEqual([]);
    expect(config.allowedHosts).toEqual([]);
  });

  it('要素が 1 つのリストは、その 1 つだけを持つ', () => {
    const config = loadServerConfig({
      FILETTO_SOURCE_PATH: sourcePath,
      FILETTO_ALLOWED_ORIGINS: 'https://app.example',
      FILETTO_ALLOWED_HOSTS: 'files.example',
    });

    expect(config.allowedOrigins).toEqual(['https://app.example']);
    expect(config.allowedHosts).toEqual(['files.example']);
  });

  const missingSourceCases: ReadonlyArray<
    readonly [string, Readonly<Record<string, string | undefined>>]
  > = [
    ['変数が無い', {}],
    ['値が undefined', { FILETTO_SOURCE_PATH: undefined }],
    ['値が空文字', { FILETTO_SOURCE_PATH: '' }],
    ['ほかの変数だけがある', { FILETTO_HOST: '0.0.0.0', FILETTO_PORT: '3000', SOURCE_PATH: 'x' }],
    ['保管パスだけがある', { FILETTO_LORE_PATH: 'C:/somewhere' }],
  ];

  it.each(missingSourceCases)(
    '原本のパスが設定されていないと ConfigError を投げ、足りない変数の名前を持つ: %s',
    (_label, env) => {
      const error = catchError(() => loadServerConfig(env));

      expect(error).toBeInstanceOf(ConfigError);
      expect(error).toBeInstanceOf(Error);
      expect((error as ConfigError).missing).toContain('FILETTO_SOURCE_PATH');
    },
  );

  it.each([
    ['数でない', 'abc'],
    ['0', '0'],
    ['上限を超える', '70000'],
    ['上限の 1 つ上', '65536'],
    ['小数', '80.5'],
    ['負の数', '-1'],
    ['数の後ろに文字が続く', '8080abc'],
  ])('ポートが解釈できないと ConfigError を投げ、missing に FILETTO_PORT を含む: %s', (_label, port) => {
    const error = catchError(() =>
      loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath, FILETTO_PORT: port }),
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).missing).toContain('FILETTO_PORT');
    expect((error as ConfigError).missing).not.toContain('FILETTO_SOURCE_PATH');
  });

  it.each([
    ['下限', '1', 1],
    ['上限', '65535', 65535],
    ['よく使う値', '8080', 8080],
  ])('ポートは 1〜65535 の整数を受ける: %s', (_label, port, expected) => {
    const config = loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath, FILETTO_PORT: port });

    expect(config.port).toBe(expected);
  });

  it('渡した環境変数だけを読む(process.env の値で補わない)', () => {
    withProcessEnv('FILETTO_SOURCE_PATH', path.join(tempRoot, 'ambient'), () => {
      expect(catchError(() => loadServerConfig({}))).toBeInstanceOf(ConfigError);
    });
    withProcessEnv('FILETTO_PORT', '9999', () => {
      expect(loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath }).port).toBe(8787);
    });
    withProcessEnv('FILETTO_HOST', '0.0.0.0', () => {
      expect(loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath }).host).toBe('127.0.0.1');
    });
    withProcessEnv('FILETTO_ALLOWED_ORIGINS', 'https://ambient.example', () => {
      expect(loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath }).allowedOrigins).toEqual([]);
    });
    withProcessEnv('FILETTO_ALLOWED_HOSTS', 'ambient.example', () => {
      expect(loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath }).allowedHosts).toEqual([]);
    });
  });

  it('原本のパスの実在は確かめない(設定の読み取りはディスクに触れない)', () => {
    const missing = path.join(tempRoot, 'not-created');

    expect(loadServerConfig({ FILETTO_SOURCE_PATH: missing }).sourcePath).toBe(missing);
    expect(fs.existsSync(missing)).toBe(false);
  });
});
