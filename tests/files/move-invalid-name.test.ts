// ファイルの名前の変更と移動で、Windows で使えない名前を新しく付けようとしたとき(F-007 基準 34)の、層の試験
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MoveError, openFileKeys, openFileMover } from '../../src/files/index.js';
import type { FileKeys, FileMover } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

const REST = { via: 'rest' } as const;
const CONTENT = 'content of docs/a.txt\n';
const NUMBERS = [...'0123456789'];

describe('使えない名前への、ファイルの名前の変更と移動(openFileMover・move)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledger: Ledger;
  let history: History;
  let fileKeys: FileKeys;
  let mover: FileMover;
  let key: string;

  const sourceFile = (relative: string): string => path.join(sourceDir, ...relative.split('/'));

  /** Every file below the source with its content, and every folder */
  function disk(): Record<string, string | null> {
    const entries = fs.readdirSync(sourceDir, { recursive: true, withFileTypes: true }).map((dirent) => {
      const absolute = path.join(dirent.parentPath, dirent.name);
      return [path.relative(sourceDir, absolute).split(path.sep).join('/'), dirent.isFile() ? fs.readFileSync(absolute, 'utf8') : null] as const;
    });
    return Object.fromEntries(entries);
  }

  async function expectRefused(from: string, to: string): Promise<void> {
    const state = (): object => ({ disk: disk(), history: history.list(), key: fileKeys.find('docs/a.txt') });
    const before = state();
    const error = await mover.move(from, to, REST).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error, JSON.stringify(to)).toBeInstanceOf(MoveError);
    expect(error, JSON.stringify(to)).toMatchObject({ code: 'invalid-name' });
    expect(state(), JSON.stringify(to)).toEqual(before);
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-move-name-')));
    sourceDir = path.join(tempRoot, 'source');
    for (const folder of ['docs', 'archive']) fs.mkdirSync(sourceFile(folder), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'ledger'));
    fs.writeFileSync(sourceFile('docs/a.txt'), CONTENT);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    history = openHistory({ ledger });
    fileKeys = openFileKeys(ledger);
    key = fileKeys.assign('docs/a.txt');
    mover = openFileMover({ source: await openSourceRoot(sourceDir), history, fileKeys });
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // `\` and `/` separate the folders of a path, so they cannot be a part of a name here
  it.each([
    ['使えない記号', [...':*?"<>|'].map((sign) => `a${sign}b.txt`)],
    ['制御文字', ['a\u0001b.txt', 'a\tb.txt', 'a\nb.txt', 'a\u001fb.txt']],
    ['末尾の . と空白', ['a.', 'a.txt.', 'a ', 'a.txt ', '...']],
    ['予約名', ['CON', 'PRN', 'AUX', 'NUL', 'con', 'Nul', ...NUMBERS.flatMap((number) => [`COM${number}`, `LPT${number}`]), 'com1', 'lpt9']],
    ['拡張子の付いた予約名', ['CON.txt', 'nul.txt', 'aux.tar.gz', 'PRN.md', 'COM0.txt', 'com1.x', 'LPT0.txt', 'Lpt9.log']],
  ])('F-007/AC-34 %sは、名前の変更でも移動でも、どの OS でも invalid-name で、ディスクも履歴も変えない', async (_label, names) => {
    for (const name of names) {
      await expectRefused('docs/a.txt', `docs/${name}`);
      await expectRefused('docs/a.txt', `archive/${name}`);
    }
  });

  it('F-007/AC-34 新しく作られる途中のフォルダーの名前が使えないときも invalid-name で、フォルダーを作らない', async () => {
    for (const to of ['a?b/a.txt', 'CON/a.txt', 'archive/nul.d/a.txt', 'archive/new./a.txt', 'new /deep/a.txt', 'new/a:b/deep/a.txt']) await expectRefused('docs/a.txt', to);
  });

  it('F-007/AC-34 使えない名前に似ていても、使える名前は断らない', async () => {
    let from = 'docs/a.txt';
    for (const to of ['docs/.hidden', 'docs/a.b c', 'docs/CONSOLE', 'docs/COM10', 'docs/LPT', 'docs/nullable.txt', 'docs/my.con', "docs/(1) & [x] 'y' #%.txt", 'new/CON1/a.txt']) {
      await mover.move(from, to, REST);
      expect(fs.readFileSync(sourceFile(to), 'utf8'), to).toBe(CONTENT);
      expect(fileKeys.find(to), to).toBe(key);
      from = to;
    }
  });

  // Windows cannot hold these files
  describe.skipIf(process.platform === 'win32')('使えない名前のファイルが既に在るとき', () => {
    const NAMES = ['a?b.txt', 'CON', 'end.'];

    it('F-007/AC-34 名前を変えずに、ほかのフォルダーへも、新しいフォルダーへも移せる', async () => {
      for (const name of NAMES) {
        fs.writeFileSync(sourceFile(`docs/${name}`), name);
        await mover.move(`docs/${name}`, `archive/${name}`, REST);
        await mover.move(`archive/${name}`, `made/${name}`, REST);
        expect(fs.readFileSync(sourceFile(`made/${name}`), 'utf8')).toBe(name);
        expect(fs.existsSync(sourceFile(`docs/${name}`))).toBe(false);
      }
    });

    it('F-007/AC-34 使える名前へ変えられる', async () => {
      for (const [index, name] of NAMES.entries()) {
        fs.writeFileSync(sourceFile(`docs/${name}`), name);
        await mover.move(`docs/${name}`, `docs/good-${index}.txt`, REST);
        expect(fs.readFileSync(sourceFile(`docs/good-${index}.txt`), 'utf8')).toBe(name);
        expect(fs.existsSync(sourceFile(`docs/${name}`))).toBe(false);
      }
    });

    it('F-007/AC-34 別の使えない名前へ変えることと、使えない名前の新しいフォルダーへ移すことは断る', async () => {
      fs.writeFileSync(sourceFile('docs/a?b.txt'), 'odd');
      for (const to of ['docs/a*b.txt', 'docs/NUL', 'x:y/a?b.txt']) await expectRefused('docs/a?b.txt', to);
    });

    it('F-007/AC-34 既に在る使えない名前のフォルダーへは移せる(新しく付ける名前ではない)', async () => {
      fs.mkdirSync(sourceFile('x:y'));
      await mover.move('docs/a.txt', 'x:y/a.txt', REST);
      expect(fs.readFileSync(sourceFile('x:y/a.txt'), 'utf8')).toBe(CONTENT);
    });
  });
});
