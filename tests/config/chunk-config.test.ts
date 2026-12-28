import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ChunkConfigError,
  ENV_CHUNK_CHARACTERS,
  ENV_CHUNK_OVERLAP_CHARACTERS,
  loadChunkConfig,
} from '../../src/config/chunk.js';

type Env = Readonly<Record<string, string | undefined>>;

const BUNDLED_DEFAULTS = path.resolve(import.meta.dirname, '..', '..', 'config', 'defaults.json');
const CHARACTERS = 'FILETTO_CHUNK_CHARACTERS';
const OVERLAP = 'FILETTO_CHUNK_OVERLAP_CHARACTERS';

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

function expectChunkError(error: unknown, message: string | RegExp): void {
  expect(error).toBeInstanceOf(ChunkConfigError);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(message);
}

describe('チャンクの設定の読み取り(loadChunkConfig)', () => {
  let tempRoot: string;
  let defaultsPath: string;

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-chunk-config-')));
    defaultsPath = path.join(tempRoot, 'defaults.json');
    fs.writeFileSync(defaultsPath, JSON.stringify({ [CHARACTERS]: '250', [OVERLAP]: '30' }));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('Task-4 環境変数の名前は FILETTO_CHUNK_CHARACTERS と FILETTO_CHUNK_OVERLAP_CHARACTERS', () => {
    expect(ENV_CHUNK_CHARACTERS).toBe(CHARACTERS);
    expect(ENV_CHUNK_OVERLAP_CHARACTERS).toBe(OVERLAP);
  });

  it('Task-4 未設定で defaultsPath も渡さないとき、同梱の既定値の 400 字・重なり 100 字', () => {
    expect(loadChunkConfig({})).toEqual({ characters: 400, overlap: 100 });
  });

  it('Task-4 同梱の config/defaults.json の値は、文字列の "400" と "100"', () => {
    const parsed = JSON.parse(fs.readFileSync(BUNDLED_DEFAULTS, 'utf8')) as Record<string, unknown>;

    expect(parsed[CHARACTERS]).toBe('400');
    expect(parsed[OVERLAP]).toBe('100');
  });

  it('Task-4 未設定のとき、defaultsPath のファイルの値を使う', () => {
    expect(loadChunkConfig({}, { defaultsPath })).toEqual({ characters: 250, overlap: 30 });
  });

  it.each([
    ['両方', { [CHARACTERS]: '800', [OVERLAP]: '200' }, { characters: 800, overlap: 200 }],
    ['字数だけ', { [CHARACTERS]: '800' }, { characters: 800, overlap: 30 }],
    ['重なりだけ', { [OVERLAP]: '200' }, { characters: 250, overlap: 200 }],
    ['下限の 1 字・重なり 0', { [CHARACTERS]: '1', [OVERLAP]: '0' }, { characters: 1, overlap: 0 }],
    ['重なりが字数より 1 小さい', { [CHARACTERS]: '10', [OVERLAP]: '9' }, { characters: 10, overlap: 9 }],
  ] as ReadonlyArray<readonly [string, Env, { characters: number; overlap: number }]>)(
    'Task-4 環境変数の値を既定値より優先する(%s)',
    (_label, env, expected) => {
      expect(loadChunkConfig(env, { defaultsPath })).toEqual(expected);
    },
  );

  it.each([['0'], ['-1'], ['400.5'], ['abc'], ['400字']])(
    'Task-4 字数が %j のとき ChunkConfigError を投げ、message は FILETTO_CHUNK_CHARACTERS を含む',
    (value) => {
      const error = catchError(() => loadChunkConfig({ [CHARACTERS]: value, [OVERLAP]: '0' }, { defaultsPath }));

      expectChunkError(error, CHARACTERS);
    },
  );

  it.each([['-1'], ['10.5'], ['abc'], ['10字']])(
    'Task-4 重なりが %j のとき ChunkConfigError を投げ、message は FILETTO_CHUNK_OVERLAP_CHARACTERS を含む',
    (value) => {
      const error = catchError(() => loadChunkConfig({ [CHARACTERS]: '400', [OVERLAP]: value }, { defaultsPath }));

      expectChunkError(error, OVERLAP);
    },
  );

  it.each([
    ['同じ', { [CHARACTERS]: '100', [OVERLAP]: '100' }],
    ['大きい', { [CHARACTERS]: '100', [OVERLAP]: '101' }],
    ['字数だけを設定し、既定の重なり 30 より小さい', { [CHARACTERS]: '20' }],
  ] as ReadonlyArray<readonly [string, Env]>)(
    'Task-4 重なりが字数以上(%s)のとき ChunkConfigError を投げ、message は環境変数の名前を含む',
    (_label, env) => {
      const error = catchError(() => loadChunkConfig(env, { defaultsPath }));

      expectChunkError(error, /FILETTO_CHUNK_(OVERLAP_)?CHARACTERS/);
    },
  );
});
