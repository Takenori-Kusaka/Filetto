import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config/index.js';
import { loadUploadConfig } from '../../src/config/upload.js';

const NAME = 'FILETTO_MAX_UPLOAD_BYTES';

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

describe('アップロードの上限の設定の読み取り(loadUploadConfig)', () => {
  it.each<[string, Readonly<Record<string, string | undefined>>]>([
    ['キーが無い', {}],
    ['undefined', { [NAME]: undefined }],
    ['空文字', { [NAME]: '' }],
  ])('(F-006 基準 4) 未設定・空(%s)のとき、上限は 1 GB(1073741824)', (_label, env) => {
    expect(loadUploadConfig(env)).toEqual({ maxUploadBytes: 1_073_741_824 });
  });

  it.each([
    ['1', 1],
    ['1048576', 1_048_576],
    ['5368709120', 5_368_709_120],
  ])('(F-006 基準 4) 環境変数の値 %s を、バイト数として読む', (value, expected) => {
    expect(loadUploadConfig({ [NAME]: value })).toEqual({ maxUploadBytes: expected });
  });

  it.each([['0'], ['-1'], ['1.5'], ['abc'], ['10MB'], ['NaN'], ['Infinity'], [' ']])(
    '(F-006 基準 4) 1 以上の整数でない値 %j は ConfigError で、missing に環境変数の名前を含む',
    (value) => {
      const error = catchError(() => loadUploadConfig({ [NAME]: value }));

      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).missing).toContain(NAME);
    },
  );
});
