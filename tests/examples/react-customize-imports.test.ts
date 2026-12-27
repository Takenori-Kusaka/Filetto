// 見本のアプリ(examples/react-customize)が「コアとアダプタを変更せずに」作られていることの検査(F-004 基準 28)。
// 見本のアプリのソースが、配られる形(@filetto/core・@filetto/react の公開の入口)だけを使い、
// コアの内部へ入らず、コアを写して改造していないことを、ブラウザを使わずに確かめる。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const EXAMPLE_DIR = path.resolve(import.meta.dirname, '../../examples/react-customize');

/** The bare specifiers the example may import */
const ALLOWED_BARE: ReadonlySet<string> = new Set(['@filetto/core', '@filetto/react', 'react', 'react/jsx-runtime', 'react-dom/client']);

/** The names of the files of the core (packages/core/src). A file of the same name in the example would be a copy */
const CORE_FILE_NAMES: ReadonlySet<string> = new Set(['file-browser.ts', 'store.ts', 'client.ts', 'trash.ts']);

/** Every file below the directory (node_modules is left out) */
function filesBelow(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  const found: string[] = [];
  for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
    if (dirent.name === 'node_modules') continue;
    const absolute = path.join(directory, dirent.name);
    if (dirent.isDirectory()) found.push(...filesBelow(absolute));
    else found.push(absolute);
  }
  return found;
}

function sourceFiles(): string[] {
  return filesBelow(EXAMPLE_DIR).filter((file) => /\.tsx?$/.test(file));
}

/** The specifiers of `import … from '…'` (and `export … from '…'`), `import '…'` and `import('…')` in the text */
function specifiersOf(text: string): string[] {
  const patterns = [
    /\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"\n]+)['"]/g,
    /\bimport\s*['"]([^'"\n]+)['"]/g,
    /\bimport\s*\(\s*['"`]([^'"`\n]+)['"`]\s*\)/g,
  ];
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1] ?? ''));
}

/** Why the specifier is not allowed in the file (undefined: allowed) */
function violationOf(file: string, specifier: string): string | undefined {
  if (/(^|[\\/])packages([\\/]|$)/.test(specifier)) return 'packages/ を含む';
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const target = path.resolve(path.dirname(file), specifier);
    return target.startsWith(EXAMPLE_DIR + path.sep) ? undefined : 'examples/react-customize/ の外へ出る';
  }
  return ALLOWED_BARE.has(specifier) ? undefined : '許された指定子でない';
}

function relative(file: string): string {
  return path.relative(EXAMPLE_DIR, file).split(path.sep).join('/');
}

describe('見本のアプリ(examples/react-customize)の import', () => {
  it('F-004/AC-28 [6] examples/react-customize/ の下に .ts・.tsx のファイルが 1 つ以上在る', () => {
    expect(sourceFiles().length).toBeGreaterThan(0);
  });

  it('F-004/AC-28 [7] import の指定子は、@filetto/core・@filetto/react・react・react/jsx-runtime・react-dom/client と、見本のアプリの中に解決される相対パスだけ', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      for (const specifier of specifiersOf(fs.readFileSync(file, 'utf8'))) {
        const violation = violationOf(file, specifier);
        if (violation !== undefined) violations.push(`${relative(file)}: '${specifier}' (${violation})`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('F-004/AC-28 [7] 検査そのものが、内部への指定子・packages/ を含む指定子・外へ出る相対パスを違反として拾う', () => {
    const file = path.join(EXAMPLE_DIR, 'src', 'main.tsx');
    const text = [
      "import { createRoot } from 'react-dom/client';",
      "import {\n  createFilettoClient,\n} from '@filetto/core';",
      "import type { FileBrowser } from '@filetto/core/src/file-browser.js';",
      "import { useFilettoStore } from '@filetto/react/src/index.js';",
      "import './app.css';",
      "import '../../../packages/core/src/store.js';",
      "export { x } from '../../other/x.js';",
      "const lazy = import('../../outside.js');",
      "const inner = import('./rows/card.js');",
      "import { y } from '../src/y.js';",
      "import vue from 'vue';",
    ].join('\n');

    const specifiers = specifiersOf(text);
    expect([...specifiers].sort()).toEqual(
      [
        'react-dom/client',
        '@filetto/core',
        '@filetto/core/src/file-browser.js',
        '@filetto/react/src/index.js',
        './app.css',
        '../../../packages/core/src/store.js',
        '../../other/x.js',
        '../../outside.js',
        './rows/card.js',
        '../src/y.js',
        'vue',
      ].sort(),
    );
    expect(specifiers.filter((specifier) => violationOf(file, specifier) !== undefined).sort()).toEqual(
      ['@filetto/core/src/file-browser.js', '@filetto/react/src/index.js', '../../../packages/core/src/store.js', '../../other/x.js', '../../outside.js', 'vue'].sort(),
    );
  });

  it('F-004/AC-28 [8] examples/react-customize/ の下に、コアのファイルと同じ名前の写し(file-browser.ts・store.ts・client.ts・trash.ts)が無い', () => {
    const files = filesBelow(EXAMPLE_DIR);
    expect(files.length).toBeGreaterThan(0);

    expect(files.filter((file) => CORE_FILE_NAMES.has(path.basename(file))).map(relative)).toEqual([]);
  });
});
