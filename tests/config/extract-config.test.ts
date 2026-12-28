import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ENV_EXTRACT_CONCURRENCY,
  ENV_EXTRACT_TIMEOUT_SECONDS,
  ExtractConfigError,
  loadExtractConfig,
} from '../../src/config/extract.js';

type Env = Readonly<Record<string, string | undefined>>;

const BUNDLED_DEFAULTS = path.resolve(import.meta.dirname, '..', '..', 'config', 'defaults.json');
const CONCURRENCY = 'FILETTO_EXTRACT_CONCURRENCY';
const TIMEOUT = 'FILETTO_EXTRACT_TIMEOUT_SECONDS';

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

describe('抽出の設定の読み取り(loadExtractConfig)', () => {
  let tempRoot: string;
  let defaultsPath: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-extract-config-'));
    defaultsPath = path.join(tempRoot, 'defaults.json');
    // 同梱の値と異なる値にして、ファイルから読んでいることを確かめる。
    fs.writeFileSync(defaultsPath, JSON.stringify({ [CONCURRENCY]: '3', [TIMEOUT]: '20' }));
  });
  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('F-002/AC-38 環境変数の名前', () => {
    expect(ENV_EXTRACT_CONCURRENCY).toBe(CONCURRENCY);
    expect(ENV_EXTRACT_TIMEOUT_SECONDS).toBe(TIMEOUT);
  });

  it('F-002/AC-38 未設定なら、同梱の既定(子プロセス 1 つ・300 秒)を使う', () => {
    expect(loadExtractConfig({})).toEqual({ concurrency: 1, timeoutMs: 300_000 });
  });

  it('F-002/AC-38 同梱の既定値は config/defaults.json に正の整数の文字列で在る', () => {
    const bundled = JSON.parse(fs.readFileSync(BUNDLED_DEFAULTS, 'utf8')) as Record<string, unknown>;

    expect(bundled).toMatchObject({ [CONCURRENCY]: '1', [TIMEOUT]: '300' });
  });

  it.each([
    ['キーが無い', {}],
    ['undefined', { [CONCURRENCY]: undefined, [TIMEOUT]: undefined }],
    ['空文字', { [CONCURRENCY]: '', [TIMEOUT]: '' }],
  ] as ReadonlyArray<readonly [string, Env]>)(
    'F-002/AC-38 未設定(%s)なら、defaultsPath のファイルの値を使う',
    (_label, env) => {
      expect(loadExtractConfig(env, { defaultsPath })).toEqual({ concurrency: 3, timeoutMs: 20_000 });
    },
  );

  it('F-002/AC-38 正の整数を読み、時間は秒からミリ秒へ直す', () => {
    expect(loadExtractConfig({ [CONCURRENCY]: '4', [TIMEOUT]: '45' }, { defaultsPath })).toEqual({
      concurrency: 4,
      timeoutMs: 45_000,
    });
  });

  it.each(
    [CONCURRENCY, TIMEOUT].flatMap((variable) => ['0', '-1', '1.5', 'abc'].map((value) => [variable, value] as const)),
  )('F-002/AC-38 %s が %j なら、名前を含む ExtractConfigError を投げる', (variable, value) => {
    const error = catchError(() => loadExtractConfig({ [variable]: value }, { defaultsPath }));

    expect(error).toBeInstanceOf(ExtractConfigError);
    expect((error as Error).message).toContain(variable);
  });
});
