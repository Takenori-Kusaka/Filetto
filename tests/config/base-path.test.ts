import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config/index.js';
import { ENV_BASE_PATH, loadServerConfig } from '../../src/config/server.js';

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

describe('ベースパスの設定の読み取り(loadServerConfig)', () => {
  let tempRoot: string;
  let sourcePath: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-'));
    sourcePath = path.join(tempRoot, 'source');
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('F-004/AC-18 環境変数の名前 ENV_BASE_PATH は FILETTO_BASE_PATH', () => {
    expect(ENV_BASE_PATH).toBe('FILETTO_BASE_PATH');
  });

  it('F-004/AC-18 FILETTO_BASE_PATH が未設定なら basePath は空文字', () => {
    expect(loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath }).basePath).toBe('');
    expect(
      loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath, FILETTO_BASE_PATH: undefined }).basePath,
    ).toBe('');
  });

  it.each([
    ['空文字', '', ''],
    ['/filetto', '/filetto', '/filetto'],
    ['末尾に / のある /filetto/', '/filetto/', '/filetto'],
    ['入れ子で末尾に / のある /a/b/', '/a/b/', '/a/b'],
    ['/ だけ', '/', ''],
  ])('F-004/AC-18 FILETTO_BASE_PATH が %s なら basePath は決まった形になる', (_label, value, expected) => {
    const config = loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath, FILETTO_BASE_PATH: value });

    expect(config.basePath).toBe(expected);
  });

  it.each([
    ['filetto'],
    ['filetto/'],
    ['./x'],
    ['http://example.com/x'],
  ])('F-004/AC-18 / で始まらない値 %s は ConfigError を投げ、missing に FILETTO_BASE_PATH を含む', (value) => {
    const error = catchError(() =>
      loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath, FILETTO_BASE_PATH: value }),
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).missing).toContain('FILETTO_BASE_PATH');
  });

  it.each([
    ['/a/../b'],
    ['/..'],
    ['/a/..'],
  ])('F-004/AC-18 .. を含む値 %s は ConfigError を投げ、missing に FILETTO_BASE_PATH を含む', (value) => {
    const error = catchError(() =>
      loadServerConfig({ FILETTO_SOURCE_PATH: sourcePath, FILETTO_BASE_PATH: value }),
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).missing).toContain('FILETTO_BASE_PATH');
  });

  it('F-004/AC-18 不正なベースパスとほかの不正が同時にあるとき、missing は両方の名前を含む', () => {
    const error = catchError(() =>
      loadServerConfig({
        FILETTO_SOURCE_PATH: sourcePath,
        FILETTO_BASE_PATH: 'filetto',
        FILETTO_PORT: 'abc',
      }),
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).missing).toContain('FILETTO_BASE_PATH');
    expect((error as ConfigError).missing).toContain('FILETTO_PORT');
  });
});
