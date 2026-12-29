import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { start } from '../../src/server/index.js';
import type { Running, StartResult } from '../../src/server/index.js';

// The tests that start open the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Asks the file system that holds the temporary directories of the tests. */
function ignoresCase(): boolean {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-case-probe-'));
  try {
    fs.writeFileSync(path.join(probe, 'probe.txt'), '');
    return fs.existsSync(path.join(probe, 'PROBE.TXT'));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
}

const CASE_SENSITIVE = !ignoresCase();

describe('台帳の置き場(FILETTO_LORE_PATH)と原本ディレクトリ', () => {
  let tempRoot: string;
  let sourceDir: string;
  let stderr: string;
  let runnings: Running[];

  async function boot(lorePath: string): Promise<StartResult> {
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: sourceDir,
        FILETTO_LORE_PATH: lorePath,
        FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
        FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
      },
      stderr: { write: (text: string) => (stderr += text) },
      listen: false,
      ingestion: false,
    });
    if (result.ok) runnings.push(result.running);
    return result;
  }

  /** The start must stop with 78, name the variable and leave the source directory as it was. */
  async function expectRefused(lorePath: string): Promise<void> {
    const before = fs.readdirSync(sourceDir, { recursive: true }).sort();
    expect(await boot(lorePath)).toEqual({ ok: false, exitCode: 78 });
    expect(stderr).toContain('FILETTO_LORE_PATH');
    expect(fs.readdirSync(sourceDir, { recursive: true }).sort()).toEqual(before);
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-lore-inside-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), 'content of docs/a.txt\n');
    stderr = '';
    runnings = [];
  });

  afterEach(async () => {
    for (const running of runnings) await running.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each([
    ['同じ', () => sourceDir],
    ['同じで、末尾に区切りが在る', () => `${sourceDir}${path.sep}`],
    ['直下の、在るフォルダの', () => path.join(sourceDir, 'docs')],
    ['直下の、まだ無いフォルダの', () => path.join(sourceDir, 'lore')],
    ['深い、まだ無いフォルダの', () => path.join(sourceDir, 'new', 'deep', 'lore')],
    ['.. を通って中へ戻る', () => `${tempRoot}${path.sep}trash${path.sep}..${path.sep}source${path.sep}lore`],
  ] as ReadonlyArray<readonly [string, () => string]>)(
    'F-001/AC-19 原本ディレクトリと%sパスなら、{ ok: false, exitCode: 78 } で、名前を標準エラー出力へ書き、原本に何も作らない',
    async (_label, lorePath) => {
      await expectRefused(lorePath());
    },
  );

  it('F-001/AC-19 リンクを通って原本ディレクトリの中を指すパスなら、起動を中止する', async () => {
    const link = path.join(tempRoot, 'link');
    fs.symlinkSync(sourceDir, link, 'junction');

    await expectRefused(path.join(link, 'lore'));
  });

  it.skipIf(CASE_SENSITIVE)('F-001/AC-19 原本ディレクトリの中を、大文字と小文字の違う表記で指しても、起動を中止する', async () => {
    await expectRefused(path.join(tempRoot, 'SOURCE', 'lore'));
  });

  it.each([
    ['隣の', 'lore'],
    ['原本ディレクトリの名前で始まる隣の', 'source-lore'],
  ])('F-001/AC-18 %sフォルダなら起動する', async (_label, name) => {
    const lorePath = path.join(tempRoot, name);
    fs.mkdirSync(lorePath);

    const result = await boot(lorePath);

    expect(result.ok, stderr).toBe(true);
    expect(fs.existsSync(path.join(lorePath, 'filetto.db'))).toBe(true);
  });
});
