// LibreOffice の実行ファイルの場所の設定(FILETTO_SOFFICE_PATH。F-006 基準 19・20)。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config/index.js';
import { loadPreviewConfig } from '../../src/config/preview.js';

const SOFFICE_PATH = 'FILETTO_SOFFICE_PATH';

describe('LibreOffice の場所の設定(loadPreviewConfig)', () => {
  let root: string;
  let missing: string;
  let first: string;
  let second: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-preview-config-')));
    missing = path.join(root, 'missing');
    first = path.join(root, 'first');
    second = path.join(root, 'second');
    for (const file of [first, second]) fs.writeFileSync(file, '', { mode: 0o755 });
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('(F-006 基準 19) 環境変数の値を、候補より優先して使う', () => {
    expect(loadPreviewConfig({ [SOFFICE_PATH]: second }, { candidates: [first] })).toEqual({ officeCommand: second });
  });

  it('(F-006 基準 20) 環境変数の指すファイルが無ければ、候補が在っても、変数の名前を示す ConfigError', () => {
    const load = (): unknown => loadPreviewConfig({ [SOFFICE_PATH]: missing }, { candidates: [first] });

    expect(load).toThrow(ConfigError);
    expect(load).toThrow(SOFFICE_PATH);
  });

  it('(F-006 基準 19) 未設定なら、候補のうち最初に在るファイル(ディレクトリは飛ばす)を使う', () => {
    expect(loadPreviewConfig({}, { candidates: [missing, root, first, second] })).toEqual({ officeCommand: first });
  });

  it('(F-006 基準 20) どの候補も無ければ、officeCommand を持たない', () => {
    expect(loadPreviewConfig({}, { candidates: [missing] })).toStrictEqual({});
  });

  it('(F-006 基準 19) 候補を渡さなければ、PATH に在る soffice も探す', () => {
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    for (const name of ['soffice', 'soffice.exe', 'soffice.com']) fs.writeFileSync(path.join(bin, name), '', { mode: 0o755 });

    // LibreOffice を導入した PC では、既定の場所が先に見つかってよい。
    const { officeCommand } = loadPreviewConfig({ PATH: [missing, bin].join(path.delimiter) });

    expect(officeCommand).toBeDefined();
    expect(fs.statSync(officeCommand as string).isFile()).toBe(true);
  });
});
