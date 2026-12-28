import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ENV_MODEL_PATH,
  ENV_SEARCH_WEIGHTS,
  loadModelConfig,
  loadSearchWeights,
  SearchConfigError,
} from '../../src/config/model.js';

type Env = Readonly<Record<string, string | undefined>>;

const WEIGHTS = 'FILETTO_SEARCH_WEIGHTS';
const BUNDLED_DEFAULTS = path.resolve(import.meta.dirname, '..', '..', 'config', 'defaults.json');

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

describe('モデルの置き場の設定(loadModelConfig)', () => {
  const derivedPath = path.resolve('filetto-zzq-derived');

  it('F-002/AC-28 環境変数の名前は FILETTO_MODEL_PATH', () => {
    expect(ENV_MODEL_PATH).toBe('FILETTO_MODEL_PATH');
  });

  it.each([
    ['キーが無い', {}],
    ['undefined', { FILETTO_MODEL_PATH: undefined }],
    ['空文字', { FILETTO_MODEL_PATH: '' }],
  ] as ReadonlyArray<readonly [string, Env]>)('F-002/AC-28 未設定・空文字(%s)なら <derivedPath>/models', (_label, env) => {
    expect(loadModelConfig(env, { derivedPath }).modelPath).toBe(path.join(derivedPath, 'models'));
  });

  it.each([
    ['絶対パス', path.resolve('filetto-zzq-models')],
    ['相対パス', path.join('filetto-zzq-models', 'store')],
  ])('F-002/AC-28 設定されていれば、その場所を絶対パスで返す(%s)', (_label, value) => {
    const { modelPath } = loadModelConfig({ FILETTO_MODEL_PATH: value }, { derivedPath });

    expect(path.isAbsolute(modelPath)).toBe(true);
    expect(modelPath).toBe(path.resolve(value));
  });
});

describe('点の統合の比率の設定(loadSearchWeights)', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-model-config-')));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('F-002/AC-20 環境変数の名前は FILETTO_SEARCH_WEIGHTS', () => {
    expect(ENV_SEARCH_WEIGHTS).toBe(WEIGHTS);
  });

  it('F-002/AC-20 未設定なら、全文検索 3・埋め込み 7', () => {
    expect(loadSearchWeights({})).toEqual({ text: 3, vector: 7 });
  });

  it('F-002/AC-20 同梱の config/defaults.json の値は "3:7"', () => {
    const parsed = JSON.parse(fs.readFileSync(BUNDLED_DEFAULTS, 'utf8')) as Record<string, unknown>;

    expect(parsed[WEIGHTS]).toBe('3:7');
  });

  it('F-002/AC-20 未設定なら defaultsPath のファイルの値を使い、環境変数が在ればそちらを優先する', () => {
    const defaultsPath = path.join(tempRoot, 'defaults.json');
    fs.writeFileSync(defaultsPath, JSON.stringify({ [WEIGHTS]: '2:9' }));

    expect(loadSearchWeights({}, { defaultsPath })).toEqual({ text: 2, vector: 9 });
    expect(loadSearchWeights({ [WEIGHTS]: '5:5' }, { defaultsPath })).toEqual({ text: 5, vector: 5 });
  });

  it.each([
    ['5:5', 5, 5],
    ['0:1', 0, 1],
    ['1:0', 1, 0],
    ['0.3:0.7', 0.3, 0.7],
  ])('F-002/AC-20 %s を受け付ける(左が全文検索、右が埋め込み)', (value, text, vector) => {
    expect(loadSearchWeights({ [WEIGHTS]: value })).toEqual({ text, vector });
  });

  it.each([['3'], ['3:7:1'], ['-1:2'], ['2:-1'], ['a:b'], ['0:0'], [':'], ['3:'], [':7'], ['   ']])(
    'F-002/AC-41 比率が %j のとき SearchConfigError を投げ、message は環境変数の名前を含む',
    (value) => {
      const error = catchError(() => loadSearchWeights({ [WEIGHTS]: value }));

      expect(error).toBeInstanceOf(SearchConfigError);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(WEIGHTS);
    },
  );
});
