// 第三者のパッケージの名前・版・ライセンスの名前・条文を集める道具(F-005 基準 10・11・12)。
// 一時フォルダに小さな node_modules を作り、道具を別のプロセスとして流して、終了コードと出力だけを見る。
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TOOL = path.join(REPO_ROOT, 'scripts', 'licenses', 'collect.mjs');

interface Result {
  readonly status: number | null;
  readonly stderr: string;
}

let temp: string;
let modules: string;
let output: string;

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-collect-'));
  modules = path.join(temp, 'node_modules');
  output = path.join(temp, 'out.txt');
  fs.mkdirSync(modules);
});

afterEach(() => {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function run(...args: string[]): Result {
  const result = spawnSync(process.execPath, [TOOL, ...args], { cwd: temp, encoding: 'utf8' });
  if (result.error !== undefined) throw result.error;
  return { status: result.status, stderr: result.stderr };
}

function collect(...options: string[]): Result {
  return run(modules, output, ...options);
}

/** Decodes strictly, so that output which is not UTF-8 fails the test. */
function readOutput(file: string = output): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
}

/** Collapses white space: line endings and indentation are not part of the contract. */
function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function write(base: string, files: Readonly<Record<string, string>>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(base, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

/** Installs a package below `parent` (a node_modules folder) and returns its folder. */
function install(
  name: string,
  files: Readonly<Record<string, string>>,
  manifest: Readonly<Record<string, unknown>> = { license: 'MIT' },
  parent: string = modules,
): string {
  const folder = path.join(parent, ...name.split('/'));
  write(folder, { 'package.json': JSON.stringify({ name, version: '1.0.0', ...manifest }), ...files });
  return folder;
}

function register(entries: Readonly<Record<string, unknown>>, files: Readonly<Record<string, string>>): string {
  const folder = path.join(temp, 'registry');
  write(folder, { 'registered.json': JSON.stringify(entries), ...files });
  return path.join(folder, 'registered.json');
}

function expectSuccess(result: Result): void {
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
}

function expectRejected(result: Result, ...names: string[]): void {
  expect(result.status).toBe(1);
  for (const name of names) expect(result.stderr).toContain(name);
  expect(fs.existsSync(output)).toBe(false);
}

describe('載せるもの', () => {
  it('F-005/AC-10 スコープの無いもの・スコープつき・入れ子のパッケージの、名前・版・ライセンスの名前・条文をすべて載せる', () => {
    const outer = install('plain-pkg', { LICENSE: 'terms of plain' }, { version: '1.2.3', license: 'LicenseRef-Plain' });
    install('@some-scope/scoped-pkg', { LICENSE: 'terms of scoped' }, { version: '4.5.6', license: 'LicenseRef-Scoped' });
    const inner = install('nested-pkg', { LICENSE: 'terms of nested' }, { version: '7.8.9', license: 'LicenseRef-Nested' }, path.join(outer, 'node_modules'));
    install('@deep-scope/deepest', { LICENSE: 'terms of deepest' }, { version: '10.11.12', license: 'LicenseRef-Deepest' }, path.join(inner, 'node_modules'));

    expectSuccess(collect());

    const text = readOutput();
    for (const part of [
      'plain-pkg', '1.2.3', 'LicenseRef-Plain', 'terms of plain',
      '@some-scope/scoped-pkg', '4.5.6', 'LicenseRef-Scoped', 'terms of scoped',
      'nested-pkg', '7.8.9', 'LicenseRef-Nested', 'terms of nested',
      '@deep-scope/deepest', '10.11.12', 'LicenseRef-Deepest', 'terms of deepest',
    ]) expect(text).toContain(part);
  });

  it('F-005/AC-10 同じ名前で版の違うパッケージが入れ子に在れば、両方の版と条文を載せる', () => {
    install('twice', { LICENSE: 'terms of the new one' }, { version: '2.0.7', license: 'MIT' });
    const host = install('host', { LICENSE: 'terms of host' });
    install('twice', { LICENSE: 'terms of the old one' }, { version: '1.0.9', license: 'MIT' }, path.join(host, 'node_modules'));

    expectSuccess(collect());

    const text = readOutput();
    for (const part of ['2.0.7', 'terms of the new one', '1.0.9', 'terms of the old one']) expect(text).toContain(part);
  });

  it('F-005/AC-10 並びは名前の順で、2 回流しても同じ内容になる', () => {
    for (const name of ['delta', 'alpha', 'charlie', 'bravo']) install(name, { LICENSE: `terms of ${name}` });
    const second = path.join(temp, 'second.txt');

    expectSuccess(collect());
    expectSuccess(run(modules, second));

    const text = readOutput();
    const positions = ['alpha', 'bravo', 'charlie', 'delta'].map((name) => text.indexOf(`terms of ${name}`));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(fs.readFileSync(second).equals(fs.readFileSync(output))).toBe(true);
  });

  it('F-005/AC-10 ASCII の外の文字を含む条文を、UTF-8 のまま載せる', () => {
    install('accented', { LICENSE: '© 2026 Université — 利用の許諾' });

    expectSuccess(collect());

    expect(readOutput()).toContain('© 2026 Université — 利用の許諾');
  });

  it.each([
    ['license が文字列', { license: 'LicenseRef-One' }, ['LicenseRef-One']],
    ['license が古い {type}', { license: { type: 'LicenseRef-Old', url: 'https://example.invalid/' } }, ['LicenseRef-Old']],
    ['licenses が配列', { licenses: [{ type: 'LicenseRef-First' }, { type: 'LicenseRef-Second' }] }, ['LicenseRef-First', 'LicenseRef-Second']],
  ])('F-005/AC-10 ライセンスの名前を読む: %s', (_label, manifest, names) => {
    install('named', { LICENSE: 'terms' }, manifest);

    expectSuccess(collect());

    const text = readOutput();
    for (const name of names) expect(text).toContain(name);
  });
});

describe('条文として数えるファイル', () => {
  it.each([
    'LICENSE', 'license', 'LICENSE.md', 'License.txt', 'LICENCE', 'licence.md', 'COPYING', 'copying.txt',
    'UNLICENSE', 'unlicense.txt', 'THIRD-PARTY-NOTICES', 'third-party-notices.txt', 'LICENSE-MIT', 'LICENSES/MIT.txt',
  ])('F-005/AC-10 %s だけが在るパッケージの条文を載せる', (file) => {
    install('one-file', { [file]: 'the only terms here' });

    expectSuccess(collect());

    expect(readOutput()).toContain('the only terms here');
  });

  it('F-005/AC-10 1 つのパッケージに条文が複数在れば、LICENSES/ の中と下のフォルダの同梱物の条文も含めて、すべて載せる', () => {
    install('bundler', {
      LICENSE: 'terms of the package',
      'THIRD-PARTY-NOTICES.txt': 'terms of third parties',
      'LICENSES/BSD.txt': 'terms in the licenses folder',
      'dist/vendor/font/LICENSE_FONT': 'terms of the bundled font',
    });

    expectSuccess(collect());

    const text = readOutput();
    for (const part of ['terms of the package', 'terms of third parties', 'terms in the licenses folder', 'terms of the bundled font']) {
      expect(text).toContain(part);
    }
  });

  it('F-005/AC-10 条文が在るとき、NOTICE の中身も一緒に載せる', () => {
    install('noticed', { LICENSE: 'terms of noticed', NOTICE: 'attribution of noticed' });

    expectSuccess(collect());

    expect(readOutput()).toContain('terms of noticed');
    expect(readOutput()).toContain('attribution of noticed');
  });

  it('F-005/AC-10 条文と一緒に license.js が在っても、コードの中身は載せない', () => {
    install('with-code', { LICENSE: 'terms of with-code', 'lib/license.js': 'export const codeMarker = 1;' });

    expectSuccess(collect());

    expect(readOutput()).toContain('terms of with-code');
    expect(readOutput()).not.toContain('codeMarker');
  });
});

describe('名前か条文の見つからないパッケージ', () => {
  it.each<readonly [string, Record<string, string>]>([
    ['ファイルが無い', {}],
    ['license.js だけ', { 'license.js': 'module.exports = 1;' }],
    ['license.mjs だけ', { 'license.mjs': 'export default 1;' }],
    ['license.ts だけ', { 'license.ts': 'export default 1;' }],
    ['空の LICENSE だけ', { LICENSE: '' }],
    ['NOTICE だけ', { NOTICE: 'attribution only' }],
    ['README だけ', { 'README.md': '# License\nMIT' }],
  ])('F-005/AC-11 条文が無い(%s)と、名前を示して終了コード 1 で、出力を作らない', (_label, files) => {
    install('no-terms', files);

    expectRejected(collect(), 'no-terms');
  });

  it('F-005/AC-11 ライセンスの名前が無いと、条文が在っても、名前を示して終了コード 1 で、出力を作らない', () => {
    install('no-name', { LICENSE: 'terms without a name' }, {});

    expectRejected(collect(), 'no-name');
  });

  it('F-005/AC-11 足りないものが複数在れば、スコープつきも入れ子も、在るだけ全部の名前を示し、足りているものは示さない', () => {
    const good = install('complete-one', { LICENSE: 'terms' });
    install('lacks-terms', {});
    install('lacks-name', { LICENSE: 'terms' }, {});
    install('@some-scope/lacks-scoped', {});
    install('lacks-nested', {}, { license: 'MIT' }, path.join(good, 'node_modules'));

    const result = collect();

    expectRejected(result, 'lacks-terms', 'lacks-name', '@some-scope/lacks-scoped', 'lacks-nested');
    // The nested one may be reported by its path, so only the lines without it are checked.
    const others = result.stderr.split('\n').filter((line) => !line.includes('lacks-nested')).join('\n');
    expect(others).not.toContain('complete-one');
  });

  it('F-005/AC-11 入れ子のパッケージの条文を、それを抱えるパッケージの条文として数えない', () => {
    const outer = install('outer-without', {});
    install('inner-with', { LICENSE: 'terms of the inner one' }, { license: 'MIT' }, path.join(outer, 'node_modules'));

    expectRejected(collect(), 'outer-without');
  });
});

describe('登録のファイル', () => {
  it('F-005/AC-11 登録した条文(登録のファイルからの相対パス)で、条文の無いパッケージを補う', () => {
    install('lacks-terms', {}, { license: 'LicenseRef-Own' });
    const file = register({ 'lacks-terms': { texts: ['texts/a.txt', 'texts/b.txt'] } }, { 'texts/a.txt': 'registered terms A', 'texts/b.txt': 'registered terms B' });

    expectSuccess(collect('--registered', file));

    const text = readOutput();
    for (const part of ['lacks-terms', 'LicenseRef-Own', 'registered terms A', 'registered terms B']) expect(text).toContain(part);
  });

  it('F-005/AC-11 登録した license で、ライセンスの名前の無いパッケージを補う', () => {
    install('lacks-both', {}, {});
    const file = register({ 'lacks-both': { license: 'LicenseRef-Registered', texts: ['a.txt'] } }, { 'a.txt': 'registered terms' });

    expectSuccess(collect('--registered', file));

    expect(readOutput()).toContain('LicenseRef-Registered');
    expect(readOutput()).toContain('registered terms');
  });

  it('F-005/AC-11 名前の末尾の * は前方一致で、当たるものをすべて補う', () => {
    install('@some-scope/native-linux', {});
    install('@some-scope/native-win32', {});
    const file = register({ '@some-scope/native-*': { texts: ['a.txt'] } }, { 'a.txt': 'registered native terms' });

    expectSuccess(collect('--registered', file));

    const text = readOutput();
    for (const part of ['@some-scope/native-linux', '@some-scope/native-win32', 'registered native terms']) expect(text).toContain(part);
  });

  it.each([
    ['前方一致に当たらない名前', 'native-*', 'other-native'],
    ['* の無い登録は、前方だけ同じ名前を補わない', 'native', 'native-linux'],
  ])('F-005/AC-11 登録に当たらないパッケージは失敗のまま: %s', (_label, key, name) => {
    install(name, {});
    const file = register({ [key]: { texts: ['a.txt'] } }, { 'a.txt': 'registered terms' });

    expectRejected(collect('--registered', file), name);
  });

  it('F-005/AC-11 登録した条文のファイルが在ないと失敗し、出力を作らない', () => {
    install('lacks-terms', {});
    const file = register({ 'lacks-terms': { texts: ['missing.txt'] } }, {});

    expect(collect('--registered', file).status).not.toBe(0);
    expect(fs.existsSync(output)).toBe(false);
  });
});

describe('対象にしないもの', () => {
  it('F-005/AC-10 ワークスペースへのリンクは、スコープの中のものも、載せず、条文が無くても失敗しない', () => {
    install('real-one', { LICENSE: 'terms of the real one' });
    const workspaces = path.join(temp, 'packages');
    const plain = install('linked-plain', {}, {}, workspaces);
    const scoped = install('linked-scoped', {}, {}, workspaces);
    fs.mkdirSync(path.join(modules, '@own'));
    // 'junction' needs no privilege on Windows, and is an ordinary symbolic link elsewhere
    fs.symlinkSync(plain, path.join(modules, 'linked-plain'), 'junction');
    fs.symlinkSync(scoped, path.join(modules, '@own', 'linked-scoped'), 'junction');

    expectSuccess(collect());

    expect(readOutput()).toContain('terms of the real one');
    expect(readOutput()).not.toContain('linked-');
  });

  it('F-005/AC-10 .bin などの . で始まるものは、載せず、失敗もしない', () => {
    install('real-one', { LICENSE: 'terms of the real one' });
    write(modules, { '.bin/tool': '#!/bin/sh\n', '.package-lock.json': '{}' });
    install('.hidden-store', {}, {});

    expectSuccess(collect());

    expect(readOutput()).not.toContain('.hidden-store');
  });

  it('F-005/AC-10 パッケージの中の、導入されたものではない package.json(dist/esm/package.json)は、パッケージとして数えない', () => {
    install('dual', { LICENSE: 'terms of dual', 'dist/esm/package.json': '{"type":"module"}' });

    expectSuccess(collect());
  });

  it.each<readonly [string, () => void]>([
    ['空の node_modules', () => {}],
    ['.bin だけ', () => { write(modules, { '.bin/tool': '' }); }],
    ['ワークスペースへのリンクだけ', () => {
      const target = install('linked', { LICENSE: 'terms' }, { license: 'MIT' }, path.join(temp, 'packages'));
      fs.symlinkSync(target, path.join(modules, 'linked'), 'junction');
    }],
  ])('F-005/AC-10 パッケージが 1 つも無ければ終了コード 1 で、出力を作らない: %s', (_label, prepare) => {
    prepare();

    expectRejected(collect());
  });
});

describe('--only', () => {
  beforeEach(() => {
    install('wanted-a', { LICENSE: 'terms of wanted-a' });
    install('@some-scope/wanted-b', { LICENSE: 'terms of wanted-b' });
    install('unwanted', { LICENSE: 'terms of unwanted' });
  });

  it('F-005/AC-12 指した名前のパッケージだけを載せる', () => {
    expectSuccess(collect('--only', 'wanted-a'));

    expect(readOutput()).toContain('terms of wanted-a');
    expect(readOutput()).not.toContain('wanted-b');
    expect(readOutput()).not.toContain('unwanted');
  });

  it('F-005/AC-12 繰り返して指すと、指したものをすべて載せる', () => {
    expectSuccess(collect('--only', 'wanted-a', '--only', '@some-scope/wanted-b'));

    expect(readOutput()).toContain('terms of wanted-a');
    expect(readOutput()).toContain('terms of wanted-b');
    expect(readOutput()).not.toContain('unwanted');
  });

  it('F-005/AC-12 指していないパッケージに条文が無くても、失敗しない', () => {
    install('broken', {});

    expectSuccess(collect('--only', 'wanted-a'));
  });

  it('F-005/AC-11 指したパッケージに条文が無ければ、終了コード 1 で、出力を作らない', () => {
    install('broken', {});

    expectRejected(collect('--only', 'broken'), 'broken');
  });

  it('F-005/AC-12 指した名前の 1 つでも見つからなければ、終了コード 1 で、出力を作らない', () => {
    expectRejected(collect('--only', 'wanted-a', '--only', 'absent-one'), 'absent-one');
  });
});

describe('使い方の誤り', () => {
  it.each<readonly [string, () => string[]]>([
    ['引数が無い', () => []],
    ['出力が無い', () => [modules]],
    ['--only の値が無い', () => [modules, output, '--only']],
    ['--registered の値が無い', () => [modules, output, '--registered']],
  ])('F-005/AC-10 %s と、終了コード 64 で、出力を作らない', (_label, args) => {
    install('fine', { LICENSE: 'terms' });

    expect(run(...args()).status).toBe(64);
    expect(fs.existsSync(output)).toBe(false);
  });
});

describe('画面に同梱する pdfjs-dist', () => {
  const PDFJS = path.join(REPO_ROOT, 'node_modules', 'pdfjs-dist');

  it('F-005/AC-12 --only pdfjs-dist で、名前・版・本体の条文と、同梱物の条文をすべて載せる', () => {
    expectSuccess(run(path.join(REPO_ROOT, 'node_modules'), output, '--only', 'pdfjs-dist'));

    const text = squash(readOutput());
    const manifest = JSON.parse(fs.readFileSync(path.join(PDFJS, 'package.json'), 'utf8')) as { version: string; license: string };
    for (const part of ['pdfjs-dist', manifest.version, manifest.license]) expect(text).toContain(part);

    // Every LICENSE* file that the package ships, so that a new bundled part is covered as well
    const shipped = fs
      .readdirSync(PDFJS, { recursive: true, encoding: 'utf8' })
      .map((name) => name.replaceAll('\\', '/'))
      .filter((name) => /(^|\/)LICENSE[^/]*$/.test(name));
    expect(shipped).toEqual(
      expect.arrayContaining([
        'LICENSE',
        'cmaps/LICENSE',
        'standard_fonts/LICENSE_FOXIT',
        'standard_fonts/LICENSE_LIBERATION',
        'wasm/LICENSE_OPENJPEG',
        'wasm/LICENSE_JBIG2',
        'wasm/LICENSE_QCMS',
      ]),
    );
    const absent = shipped.filter((name) => !text.includes(squash(fs.readFileSync(path.join(PDFJS, name), 'utf8'))));
    expect(absent).toEqual([]);
  });
});
