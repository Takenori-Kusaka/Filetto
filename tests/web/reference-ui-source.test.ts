// 参照実装(web/)のソースに対する検査(ブラウザを使わない)。F-004 基準 21・22。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB_DIR = path.resolve(import.meta.dirname, '../../web');
const SRC_DIR = path.join(WEB_DIR, 'src');
const INDEX_HTML = path.join(WEB_DIR, 'index.html');

/** The public entries of the core and of the adapter; nothing below them */
const PUBLIC_PACKAGES: readonly string[] = ['@filetto/core', '@filetto/dom'];

/** The one outside library the reference UI uses: it draws the page of a PDF (F-003 Task-10) */
const ALLOWED_LIBRARIES: readonly string[] = ['pdfjs-dist', 'pdfjs-dist/build/pdf.worker.min.mjs?worker'];

/** Ways to make the browser parse a string as HTML */
const HTML_SINKS: ReadonlyArray<readonly [string, RegExp]> = [
  ['innerHTML', /innerHTML/],
  ['outerHTML', /outerHTML/],
  ['insertAdjacentHTML', /insertAdjacentHTML/],
  ['document.write', /document\s*\.\s*write/],
];

function filesBelow(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  const found: string[] = [];
  for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, dirent.name);
    if (dirent.isDirectory()) found.push(...filesBelow(absolute));
    else found.push(absolute);
  }
  return found.sort();
}

function sourceFiles(): string[] {
  return filesBelow(SRC_DIR).filter((file) => file.endsWith('.ts'));
}

function relativeToWeb(file: string): string {
  return path.relative(WEB_DIR, file).split(path.sep).join('/');
}

function readIndexHtml(): string {
  if (!fs.existsSync(INDEX_HTML)) throw new Error('web/index.html が在りません');
  return fs.readFileSync(INDEX_HTML, 'utf8');
}

/** The specifiers of `import … from`・`export … from`・`import '…'`・`import('…')` in the text */
function specifiersOf(text: string): string[] {
  const found: string[] = [];
  const patterns: readonly RegExp[] = [
    // import … from '…' / export … from '…' (also over several lines)
    /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"\n]+)\1/g,
    // import '…'
    /\bimport\s*(['"])([^'"\n]+)\1/g,
    // import('…')
    /\bimport\s*\(\s*(['"`])([^'"`\n]+)\1/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (match[2] !== undefined) found.push(match[2]);
    }
  }
  return found;
}

/** Dynamic imports whose argument is not one string literal (they cannot be checked) */
function opaqueDynamicImports(text: string): string[] {
  return [...text.matchAll(/\bimport\s*\(\s*(?!['"`])[^)]*\)?/g)].map((match) => match[0]);
}

/** Why the specifier is not allowed; null if it is allowed */
function violationOf(file: string, specifier: string): string | null {
  if (PUBLIC_PACKAGES.includes(specifier) || ALLOWED_LIBRARIES.includes(specifier)) return null;
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    if (/(^|\/)packages\//.test(specifier)) return 'packages/ を含む';
    const withoutQuery = specifier.replace(/[?#].*$/, '');
    const target = path.resolve(path.dirname(file), withoutQuery);
    if (target !== SRC_DIR && !target.startsWith(SRC_DIR + path.sep)) return 'web/src/ の外へ出る';
    return null;
  }
  return '@filetto/core・@filetto/dom・pdfjs-dist・web/src/ の中の相対パスのいずれでもない';
}

describe('参照実装のソース(web/)', () => {
  it('F-004/AC-21 web/src/ の下に .ts のファイルが 1 つ以上在る', () => {
    expect(sourceFiles().length).toBeGreaterThanOrEqual(1);
  });

  it('F-004/AC-21 web/src/ の .ts の import の指定子は、@filetto/core・@filetto/dom・pdfjs-dist・web/src/ の中に解決される相対パスだけ', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThanOrEqual(1);

    const violations: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const specifier of specifiersOf(text)) {
        const reason = violationOf(file, specifier);
        if (reason !== null) violations.push(`${relativeToWeb(file)}: '${specifier}'(${reason})`);
      }
      for (const expression of opaqueDynamicImports(text)) {
        violations.push(`${relativeToWeb(file)}: ${expression}(文字列の定数でない動的 import は検査できない)`);
      }
    }

    expect(violations).toEqual([]);
  });

  it.each(HTML_SINKS)('F-004/AC-21 web/src/ の .ts と web/index.html は %s を含まない', (_name, pattern) => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThanOrEqual(1);
    const html = readIndexHtml();

    const found = files.filter((file) => pattern.test(fs.readFileSync(file, 'utf8'))).map(relativeToWeb);
    if (pattern.test(html)) found.push('index.html');

    expect(found).toEqual([]);
  });

  it('F-004/AC-22 web/index.html の src・href の値は、/ で始まる絶対パスと http://・https:// で始まる URL を含まない', () => {
    const html = readIndexHtml();

    const values = [...html.matchAll(/(?<![\w-])(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)].map((match) =>
      (match[1] ?? match[2] ?? match[3] ?? '').trim(),
    );
    const absolute = values.filter((value) => value.startsWith('/') || /^https?:\/\//i.test(value));

    expect(absolute).toEqual([]);
  });
});

describe('検査の道具(指定子の取り出しと判定)', () => {
  const file = path.join(SRC_DIR, 'views', 'list.ts');

  it('F-004/AC-21 4 つの書き方(import … from・export … from・import "…"・動的 import)の指定子を取り出す', () => {
    const text = [
      "import { a } from '@filetto/core';",
      'import type {\n  B,\n  C,\n} from "@filetto/dom";',
      "export * from './x.js';",
      "export { y } from '../y.js';",
      "import './style.css';",
      "const z = await import('./z.js');",
      'const w = await import(`react`);',
    ].join('\n');

    expect(specifiersOf(text).sort()).toEqual(['../y.js', './style.css', './x.js', './z.js', '@filetto/core', '@filetto/dom', 'react'].sort());
    expect(opaqueDynamicImports(text)).toEqual([]);
    expect(opaqueDynamicImports('await import(name);').length).toBe(1);
  });

  it.each([
    ['@filetto/core', true],
    ['@filetto/dom', true],
    ['./state.js', true],
    ['../main.js', true],
    ['../style.css?inline', true],
    ['@filetto/core/src/client.js', false],
    ['@filetto/dom/dist/internal.js', false],
    ['@filetto/react', false],
    ['../../../packages/core/src/index.js', false],
    ['../../outside.js', false],
    ['../../../src/api/index.js', false],
    ['pdfjs-dist', true],
    ['pdfjs-dist/build/pdf.worker.min.mjs?worker', true],
    ['pdfjs-dist/legacy/build/pdf.mjs', false],
    ['react', false],
    ['vue', false],
    ['svelte', false],
    ['svelte/store', false],
    ['node:fs', false],
  ] as ReadonlyArray<readonly [string, boolean]>)('F-004/AC-21 web/src/views/list.ts からの指定子 %s を許すか: %s', (specifier, allowed) => {
    expect(violationOf(file, specifier) === null).toBe(allowed);
  });
});
