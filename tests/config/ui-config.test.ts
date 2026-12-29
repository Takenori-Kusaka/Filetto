// 画面(参照実装)のファイルのディレクトリの設定(FILETTO_UI_PATH)の読み取りと、起動への反映(F-004 基準 22)。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UiConfigError, loadUiConfig } from '../../src/config/ui.js';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

const UI_PATH = 'FILETTO_UI_PATH';
const INDEX_HTML = '<!doctype html><title>Filetto</title><script type="module" src="./assets/app.js"></script>';

function catchError(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must throw, but it returned');
}

function expectUiConfigError(error: unknown): void {
  expect(error).toBeInstanceOf(UiConfigError);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(UI_PATH);
}

describe('画面のファイルのディレクトリの設定', () => {
  let tempRoot: string;
  /** A directory that has index.html */
  let uiDir: string;
  /** Another directory that has index.html */
  let otherUiDir: string;
  /** A directory that exists and has no index.html */
  let emptyDir: string;
  /** A path where nothing exists */
  let missingDir: string;

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-ui-config-')));
    uiDir = path.join(tempRoot, 'ui');
    otherUiDir = path.join(tempRoot, 'other-ui');
    emptyDir = path.join(tempRoot, 'empty');
    missingDir = path.join(tempRoot, 'missing');
    for (const directory of [uiDir, otherUiDir]) {
      fs.mkdirSync(path.join(directory, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(directory, 'index.html'), INDEX_HTML);
      fs.writeFileSync(path.join(directory, 'assets', 'app.js'), 'console.log("ui");\n');
    }
    fs.mkdirSync(emptyDir);
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('loadUiConfig', () => {
    it('F-004/AC-22 FILETTO_UI_PATH のディレクトリに index.html が在るとき、uiDir はその絶対パス', () => {
      const config = loadUiConfig({ [UI_PATH]: uiDir });

      expect(config.uiDir).not.toBeNull();
      expect(path.isAbsolute(config.uiDir ?? '')).toBe(true);
      expect(path.resolve(config.uiDir ?? '')).toBe(path.resolve(uiDir));
    });

    it('F-004/AC-22 FILETTO_UI_PATH が設定されているとき、options.defaultDir より FILETTO_UI_PATH を採る', () => {
      const config = loadUiConfig({ [UI_PATH]: uiDir }, { defaultDir: otherUiDir });

      expect(path.resolve(config.uiDir ?? '')).toBe(path.resolve(uiDir));
    });

    it('F-004/AC-22 FILETTO_UI_PATH のディレクトリが無いとき、FILETTO_UI_PATH を含む UiConfigError を投げる', () => {
      expectUiConfigError(catchError(() => loadUiConfig({ [UI_PATH]: missingDir })));
    });

    it('F-004/AC-22 FILETTO_UI_PATH のディレクトリに index.html が無いとき、FILETTO_UI_PATH を含む UiConfigError を投げる', () => {
      expectUiConfigError(catchError(() => loadUiConfig({ [UI_PATH]: emptyDir })));
    });

    it('F-004/AC-22 FILETTO_UI_PATH がファイルを指すとき(ディレクトリでない)、FILETTO_UI_PATH を含む UiConfigError を投げる', () => {
      expectUiConfigError(catchError(() => loadUiConfig({ [UI_PATH]: path.join(uiDir, 'index.html') })));
    });

    it('F-004/AC-22 FILETTO_UI_PATH が誤りのとき、options.defaultDir に index.html が在っても UiConfigError を投げる', () => {
      expectUiConfigError(catchError(() => loadUiConfig({ [UI_PATH]: missingDir }, { defaultDir: uiDir })));
      expectUiConfigError(catchError(() => loadUiConfig({ [UI_PATH]: emptyDir }, { defaultDir: uiDir })));
    });

    it.each([
      ['未設定', {}],
      ['undefined', { [UI_PATH]: undefined }],
      ['空文字', { [UI_PATH]: '' }],
    ] as ReadonlyArray<readonly [string, Record<string, string | undefined>]>)(
      'F-004/AC-22 FILETTO_UI_PATH が%sで、options.defaultDir に index.html が在るとき、uiDir はそのパス',
      (_label, env) => {
        const config = loadUiConfig(env, { defaultDir: uiDir });

        expect(path.isAbsolute(config.uiDir ?? '')).toBe(true);
        expect(path.resolve(config.uiDir ?? '')).toBe(path.resolve(uiDir));
      },
    );

    it.each([
      ['未設定', {}],
      ['undefined', { [UI_PATH]: undefined }],
      ['空文字', { [UI_PATH]: '' }],
    ] as ReadonlyArray<readonly [string, Record<string, string | undefined>]>)(
      'F-004/AC-22 FILETTO_UI_PATH が%sで、options.defaultDir に index.html が無いとき、uiDir は null(誤りにしない)',
      (_label, env) => {
        expect(loadUiConfig(env, { defaultDir: emptyDir }).uiDir).toBeNull();
        expect(loadUiConfig(env, { defaultDir: missingDir }).uiDir).toBeNull();
      },
    );

    it('F-004/AC-22 process.env ではなく、渡した env を読む', () => {
      const saved = process.env[UI_PATH];
      process.env[UI_PATH] = uiDir;
      try {
        expect(loadUiConfig({}, { defaultDir: missingDir }).uiDir).toBeNull();
      } finally {
        if (saved === undefined) delete process.env[UI_PATH];
        else process.env[UI_PATH] = saved;
      }
    });
  });

  describe('起動(start)', () => {
    // Every start opens the Lore storage.
    vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

    let runnings: Running[];
    let stderr: string[];

    beforeEach(() => {
      runnings = [];
      stderr = [];
      fs.mkdirSync(path.join(tempRoot, 'source'));
    });

    afterEach(async () => {
      for (const running of runnings) await running.close();
    });

    function env(extra: Record<string, string>): Record<string, string> {
      return {
        FILETTO_SOURCE_PATH: path.join(tempRoot, 'source'),
        FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
        FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
        FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
        ...extra,
      };
    }

    async function boot(extra: Record<string, string>): Promise<Awaited<ReturnType<typeof start>>> {
      const result = await start({ env: env(extra), stderr: { write: (text: string) => stderr.push(text) }, listen: false, ingestion: false });
      if (result.ok) runnings.push(result.running);
      return result;
    }

    function stderrLines(): string[] {
      return stderr.join('').split(/\r?\n/);
    }

    it.each([
      ['ディレクトリが無い', () => missingDir],
      ['index.html が無い', () => emptyDir],
    ] as ReadonlyArray<readonly [string, () => string]>)(
      'F-004/AC-22 FILETTO_UI_PATH の%sとき、{ ok: false, exitCode: 78 } を返し、stderr に FILETTO_UI_PATH を含む行を書く',
      async (_label, directory) => {
        const result = await boot({ [UI_PATH]: directory() });

        expect(result).toEqual({ ok: false, exitCode: 78 });
        expect(stderrLines().some((line) => line.includes(UI_PATH))).toBe(true);
      },
    );

    it('F-004/AC-22 FILETTO_UI_PATH が正しいとき、起動して、handle(GET /) が画面(200・text/html・index.html の本文)を返す', async () => {
      const result = await boot({ [UI_PATH]: uiDir });

      if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
      const response = await result.running.handle(new Request('http://127.0.0.1/'));
      expect(response.status).toBe(200);
      expect((response.headers.get('content-type') ?? '').toLowerCase()).toMatch(/^text\/html\b/);
      expect(await response.text()).toBe(INDEX_HTML);
    });
  });
});
