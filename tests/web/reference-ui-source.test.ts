// 参照実装(web/)のソースに対する検査(ブラウザを使わない)。F-004 基準 21・22、F-006 基準 24・33、ADR-0012。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB_DIR = path.resolve(import.meta.dirname, '../../web');
const SRC_DIR = path.join(WEB_DIR, 'src');
const INDEX_HTML = path.join(WEB_DIR, 'index.html');

/** The public entries of the core and of the React adapter; nothing below them */
const PUBLIC_PACKAGES: readonly string[] = ['@filetto/core', '@filetto/react'];

const FLUENT = '@fluentui/react-components';

/** The outside libraries of the reference UI: React and Fluent UI (ADR-0012), and the one that draws the page of a PDF (F-003 Task-10) */
const ALLOWED_LIBRARIES: readonly string[] = [
  'react',
  'react-dom/client',
  FLUENT,
  '@fluentui/react-icons',
  'pdfjs-dist',
  'pdfjs-dist/build/pdf.worker.min.mjs?worker',
];

/** The parts of the screen that must be made of Fluent UI, and the components of Fluent UI that make them (one of them is enough) */
const FLUENT_PARTS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['木', ['Tree', 'FlatTree']],
  ['一覧表', ['DataGrid', 'Table']],
  ['メニュー', ['Menu']],
  ['ツールバー', ['Toolbar']],
  ['パンくず', ['Breadcrumb']],
  ['タブ', ['TabList']],
  ['ダイアログ', ['Dialog']],
];

/** The contents that may be fetched without the core: of a document (also for the preview), and of a version */
const CONTENT_PATHS: readonly RegExp[] = [/^documents\/[^/]+\/(?:content|pdf|thumbnail|text)$/, /^versions\/[^/]+$/];

/** Ways to make the browser parse a string as HTML */
const HTML_SINKS: ReadonlyArray<readonly [string, RegExp]> = [
  ['innerHTML', /innerHTML/],
  ['outerHTML', /outerHTML/],
  ['dangerouslySetInnerHTML', /dangerouslySetInnerHTML/],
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
  return filesBelow(SRC_DIR).filter((file) => /\.tsx?$/.test(file));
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
  return `@filetto/core・@filetto/react・${ALLOWED_LIBRARIES.join('・')}・web/src/ の中の相対パスのいずれでもない`;
}

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/.*$/gm, '$1');
}

/** What the text does with the REST API without the core, except for getting the contents */
function directApiUses(text: string): string[] {
  const code = withoutComments(text);
  const found: string[] = [];
  // The places below /api. An embedded value is written as `*`; a place that is put together in another way cannot be checked, and is reported
  for (const match of code.matchAll(/\bapi\/((?:\$\{[^}]*\}|[^\s'"`])*)/g)) {
    const place = (match[1] ?? '').replace(/\$\{[^}]*\}/g, '*').replace(/[?#].*$/, '');
    if (!CONTENT_PATHS.some((allowed) => allowed.test(place))) found.push(match[0]);
  }
  for (const pattern of [
    /\/api(?=['"`$])/g,
    /['"`]api['"`]/g,
    /\b(?:XMLHttpRequest|sendBeacon|EventSource|WebSocket)\b/g,
    // Getting is the default: a request with another method changes something
    /\bmethod\s*:\s*['"`](?!GET\b)\w+['"`]/gi,
  ]) {
    found.push(...[...code.matchAll(pattern)].map((match) => match[0]));
  }
  return found;
}

/** The names of Fluent UI that the text imports as values and writes as elements (`<Name`) */
function fluentElementsOf(text: string): string[] {
  const code = withoutComments(text);
  const found: string[] = [];
  for (const match of code.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*(['"])([^'"\n]+)\2/g)) {
    if (match[3] !== FLUENT) continue;
    for (const item of (match[1] ?? '').split(',')) {
      const [imported, local = imported] = item.trim().split(/\s+as\s+/);
      if (imported !== undefined && imported !== '' && local !== undefined && new RegExp(`<${local}(?![\\w.])`).test(code)) found.push(imported);
    }
  }
  return found;
}

/** Elements of HTML that are made by hand into one of the parts of FLUENT_PARTS */
function handmadeParts(text: string): string[] {
  // `=>` in an attribute does not close the tag
  const code = withoutComments(text).replaceAll('=>', '  ');
  const role = /<[a-z][\w-]*\s[^<>]*?\brole=(?:\{\s*)?['"`](?:tree|treeitem|grid|treegrid|menu|menubar|menuitem\w*|toolbar|tablist|tab|dialog|alertdialog)['"`]/g;
  return [...code.matchAll(role), ...code.matchAll(/<(?:dialog|menu)(?![\w-])/g)].map((match) => match[0]);
}

describe('参照実装のソース(web/)', () => {
  it('F-004/AC-21 web/src/ の下に .ts か .tsx のファイルが 1 つ以上在る', () => {
    expect(sourceFiles().length).toBeGreaterThanOrEqual(1);
  });

  it('F-004/AC-21 web/src/ の .ts・.tsx の import の指定子は、@filetto/core・@filetto/react・React・Fluent UI・pdfjs-dist と、web/src/ の中に解決される相対パスだけ', () => {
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

  it.each(HTML_SINKS)('F-004/AC-21 web/src/ の .ts・.tsx と web/index.html は %s を含まない', (_name, pattern) => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThanOrEqual(1);
    const html = readIndexHtml();

    const found = files.filter((file) => pattern.test(fs.readFileSync(file, 'utf8'))).map(relativeToWeb);
    if (pattern.test(html)) found.push('index.html');

    expect(found).toEqual([]);
  });

  it('F-006/AC-33 web/src/ の .ts・.tsx は、内容の取得のほかに、REST API を直接呼ばない', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThanOrEqual(1);

    const found = files.flatMap((file) => directApiUses(fs.readFileSync(file, 'utf8')).map((use) => `${relativeToWeb(file)}: ${use}`));

    expect(found).toEqual([]);
  });

  it.each(FLUENT_PARTS)('F-006/AC-24 %s は、Fluent UI の部品(%j のどれか)で作る', (_part, components) => {
    const used = sourceFiles().flatMap((file) => fluentElementsOf(fs.readFileSync(file, 'utf8')));

    expect(components.filter((component) => used.includes(component)).length, `使っている部品: ${[...new Set(used)].sort().join('・')}`).toBeGreaterThanOrEqual(1);
  });

  it('F-006/AC-24 木・一覧表・メニュー・ツールバー・タブ・ダイアログの役割を、HTML の要素に手で付けない', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThanOrEqual(1);

    const found = files.flatMap((file) => handmadeParts(fs.readFileSync(file, 'utf8')).map((element) => `${relativeToWeb(file)}: ${element}`));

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
      'import type {\n  B,\n  C,\n} from "@filetto/react";',
      "export * from './x.js';",
      "export { y } from '../y.js';",
      "import './style.css';",
      "const z = await import('./z.js');",
      'const w = await import(`react`);',
    ].join('\n');

    expect(specifiersOf(text).sort()).toEqual(['../y.js', './style.css', './x.js', './z.js', '@filetto/core', '@filetto/react', 'react'].sort());
    expect(opaqueDynamicImports(text)).toEqual([]);
    expect(opaqueDynamicImports('await import(name);').length).toBe(1);
  });

  it.each([
    ['@filetto/core', true],
    ['@filetto/react', true],
    ['react', true],
    ['react-dom/client', true],
    ['@fluentui/react-components', true],
    ['@fluentui/react-icons', true],
    ['./state.js', true],
    ['../main.js', true],
    ['../style.css?inline', true],
    ['@filetto/core/src/client.js', false],
    ['@filetto/react/dist/internal.js', false],
    ['@filetto/dom', false],
    ['react-dom', false],
    ['@fluentui/react-components/unstable', false],
    ['@fluentui/react-tree', false],
    ['../../../packages/core/src/index.js', false],
    ['../../outside.js', false],
    ['../../../src/api/index.js', false],
    ['pdfjs-dist', true],
    ['pdfjs-dist/build/pdf.worker.min.mjs?worker', true],
    ['pdfjs-dist/legacy/build/pdf.mjs', false],
    ['vue', false],
    ['svelte', false],
    ['svelte/store', false],
    ['node:fs', false],
  ] as ReadonlyArray<readonly [string, boolean]>)('F-004/AC-21 web/src/views/list.ts からの指定子 %s を許すか: %s', (specifier, allowed) => {
    expect(violationOf(file, specifier) === null).toBe(allowed);
  });

  it.each([
    ['fetch(`${base}/api/documents/${encodeURIComponent(id)}/content?revision=${revision}`)', 0],
    ['fetch(`${base}/api/documents/${id}/pdf`)', 0],
    ['<img src={`${base}/api/documents/${id}/thumbnail`} />', 0],
    ["fetch(base + '/api/versions/' + id)", 1],
    ['<a href={`${base}/api/versions/${id}?path=${encodeURIComponent(path)}`}>', 0],
    ["// GET '/api/files' は、コアが呼ぶ", 0],
    ["fetch('./api/files?path=')", 1],
    ['fetch(`${base}/api/documents/${id}/views`)', 1],
    ['fetch(`${base}/api/documents/${id}/${kind}`)', 1],
    ["fetch(base + '/api' + place)", 1],
    ["fetch(url, { method: 'POST' })", 1],
    ["fetch(url, { method: 'GET' })", 0],
    ['new XMLHttpRequest()', 1],
  ] as ReadonlyArray<readonly [string, number]>)('F-006/AC-33 %s の、直接の呼び出しの数: %i', (text, count) => {
    expect(directApiUses(text)).toHaveLength(count);
  });

  it('F-006/AC-24 Fluent UI から import して、要素として書いた部品だけを数える', () => {
    const text = [
      "import {\n  Tree,\n  Menu as FluentMenu,\n  Dialog,\n  type TableProps,\n} from '@fluentui/react-components';",
      "import { Toolbar } from './toolbar';",
      'const a = <Tree aria-label="x"><TreeItem /></Tree>;',
      'const b = <FluentMenu />;',
      'const c = <Toolbar />;',
      'const d = <DialogTitle />; // <Dialog />',
    ].join('\n');

    expect(fluentElementsOf(text)).toEqual(['Tree', 'Menu']);
  });

  it.each([
    ['<div className="x" role="tree">', 1],
    ["<ul onClick={() => close()} role={'menu'}>", 1],
    ['<dialog open>', 1],
    ['<Table role="grid">', 0],
    ['<div role="listbox">', 0],
    ['<p role="status">', 0],
  ] as ReadonlyArray<readonly [string, number]>)('F-006/AC-24 %s の、手で作った部品の数: %i', (text, count) => {
    expect(handmadeParts(text)).toHaveLength(count);
  });
});
