import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config/index.js';
import { ENV_TRASH_PATH, loadTrashConfig } from '../../src/config/trash.js';

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

describe('ゴミ箱の置き場の設定の読み取り(loadTrashConfig)', () => {
  let tempRoot: string;
  let sourcePath: string;

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-trash-config-')));
    sourcePath = path.join(tempRoot, 'source');
    fs.mkdirSync(sourcePath);
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[19] 未設定', () => {
    it.each([
      ['キーが無い', {}],
      ['undefined', { FILETTO_TRASH_PATH: undefined }],
      ['空文字', { FILETTO_TRASH_PATH: '' }],
    ] as ReadonlyArray<readonly [string, Readonly<Record<string, string | undefined>>]>)(
      'Task-4 FILETTO_TRASH_PATH が未設定・空文字(%s)のとき、ConfigError を投げ、missing に FILETTO_TRASH_PATH を含む',
      (_label, env) => {
        const error = catchError(() => loadTrashConfig(env, { sourcePath }));

        expect(error).toBeInstanceOf(ConfigError);
        expect((error as ConfigError).missing).toContain('FILETTO_TRASH_PATH');
      },
    );
  });

  describe('[20] 原本ディレクトリとの位置', () => {
    it.each([
      ['原本ディレクトリと同じ', (): string => sourcePath],
      ['原本ディレクトリの中(<sourcePath>/trash)', (): string => path.join(sourcePath, 'trash')],
      ['原本ディレクトリの中の、名前が .. で始まるもの(<sourcePath>/..trash)', (): string => path.join(sourcePath, '..trash')],
      ['原本ディレクトリの中の深い階層(<sourcePath>/a/trash)', (): string => path.join(sourcePath, 'a', 'trash')],
    ] as ReadonlyArray<readonly [string, () => string]>)(
      'Task-4 値が %s のとき、ConfigError を投げ、missing に FILETTO_TRASH_PATH を含む',
      (_label, value) => {
        const error = catchError(() => loadTrashConfig({ FILETTO_TRASH_PATH: value() }, { sourcePath }));

        expect(error).toBeInstanceOf(ConfigError);
        expect((error as ConfigError).missing).toContain('FILETTO_TRASH_PATH');
      },
    );

    it('Task-4 sourcePath に名前が前方一致するだけの別のディレクトリ(<sourcePath>-trash)は受け付ける', () => {
      const sibling = `${sourcePath}-trash`;

      const config = loadTrashConfig({ FILETTO_TRASH_PATH: sibling }, { sourcePath });

      expect(config.trashPath).toBe(path.resolve(sibling));
    });
  });

  describe('[21] 原本ディレクトリの外', () => {
    it('Task-4 環境変数の名前 ENV_TRASH_PATH は FILETTO_TRASH_PATH', () => {
      expect(ENV_TRASH_PATH).toBe('FILETTO_TRASH_PATH');
    });

    it('Task-4 原本ディレクトリの外の絶対パスなら { trashPath } を返し、値は絶対パス', () => {
      const trashPath = path.join(tempRoot, 'trash');

      const config = loadTrashConfig({ FILETTO_TRASH_PATH: trashPath }, { sourcePath });

      expect(path.isAbsolute(config.trashPath)).toBe(true);
      expect(config.trashPath).toBe(path.resolve(trashPath));
    });

    it('Task-4 ほかの環境変数があっても、FILETTO_TRASH_PATH の値を読む', () => {
      const trashPath = path.join(tempRoot, 'trash');

      const config = loadTrashConfig(
        { FILETTO_SOURCE_PATH: sourcePath, FILETTO_TRASH_PATH: trashPath, FILETTO_PORT: '8787' },
        { sourcePath },
      );

      expect(config.trashPath).toBe(path.resolve(trashPath));
    });

    it('Task-4 相対パスの入力は絶対パスへ直す', () => {
      const relative = path.join('filetto-zzq-relative-trash', 'items');

      const config = loadTrashConfig({ FILETTO_TRASH_PATH: relative }, { sourcePath });

      expect(path.isAbsolute(config.trashPath)).toBe(true);
      expect(config.trashPath).toBe(path.resolve(relative));
    });
  });
});
