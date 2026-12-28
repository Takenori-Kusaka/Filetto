// 4 つのアダプタ(React・Vue・Svelte・素の JS)を、利用者のアプリに当たる最小のページ(hosts/)へ組み込み、
// 実物の Filetto のサーバーにつないで、chromium・firefox・webkit のそれぞれで確かめる(F-004 基準 12・29)。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import react from '@vitejs/plugin-react';
import vue from '@vitejs/plugin-vue';
import { chromium, firefox, webkit } from 'playwright';
import type { Browser, BrowserContext, BrowserType, Locator, Page } from 'playwright';
import type { PluginOption } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildHost, startStack } from './harness.js';
import type { Stack } from './harness.js';

const HOSTS_DIR = path.resolve(import.meta.dirname, 'hosts');
const SETUP_TIMEOUT = 120_000;
const TEST_TIMEOUT = 60_000;
/** How long a change of the screen (or of the directories) is awaited */
const WAIT = { timeout: 20_000 };

const HOSTS: ReadonlyArray<{ host: string; plugins: () => PluginOption[] }> = [
  { host: 'react', plugins: () => [react()] },
  { host: 'vue', plugins: () => [vue()] },
  { host: 'svelte', plugins: () => [svelte()] },
  { host: 'dom', plugins: () => [] },
];

const BROWSERS: ReadonlyArray<{ engine: string; type: BrowserType }> = [
  { engine: 'chromium', type: chromium },
  { engine: 'firefox', type: firefox },
  { engine: 'webkit', type: webkit },
];

const FILES: Readonly<Record<string, string>> = {
  'docs/a.txt': 'alpha',
  'docs/b.txt': 'bravo',
  'docs/sub/c.txt': 'charlie',
};

const DOCS = ['a.txt', 'b.txt', 'sub'];

/** host → the directory of the built page (built once per host) */
const sites = new Map<string, string>();

interface Session {
  readonly stack: Stack;
  readonly context: BrowserContext;
  readonly page: Page;
  /** Console output of the type `error`, and uncaught errors of the page */
  readonly consoleErrors: string[];
}

function filesBelow(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  const found: string[] = [];
  for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, dirent.name);
    if (dirent.isDirectory()) found.push(...filesBelow(absolute));
    else found.push(absolute);
  }
  return found;
}

function byTestId(scope: Page | Locator, testId: string): Locator {
  return scope.locator(`[data-testid="${testId}"]`);
}

function rowsOf(page: Page): Locator {
  return byTestId(page, 'list').locator('> li');
}

function rowOf(page: Page, name: string): Locator {
  return rowsOf(page).filter({ has: page.locator('[data-testid="name"]', { hasText: new RegExp(`^${name.replaceAll('.', '\\.')}$`) }) });
}

/** The names of the rows of the list, sorted */
async function rowNames(page: Page): Promise<string[]> {
  const names = await rowsOf(page).locator('[data-testid="name"]').allTextContents();
  return names.map((name) => name.trim()).sort();
}

async function crumbNames(page: Page): Promise<string[]> {
  const names = await byTestId(page, 'breadcrumbs').locator('[data-testid="crumb"]').allTextContents();
  return names.map((name) => name.trim());
}

async function trashPaths(page: Page): Promise<string[]> {
  const paths = await byTestId(page, 'trash').locator('> li [data-testid="original-path"]').allTextContents();
  return paths.map((value) => value.trim());
}

async function textOf(page: Page, testId: string): Promise<string> {
  return ((await byTestId(page, testId).textContent()) ?? '').trim();
}

/** Waits until the page shows the listing of `docs` and is not loading */
async function expectDocsListed(page: Page): Promise<void> {
  await expect.poll(() => rowNames(page), WAIT).toEqual(DOCS);
  await expect.poll(() => textOf(page, 'loading'), WAIT).toBe('false');
}

/** [16] No console output of the type `error` (failed requests the scenario expects, such as a 404, are left out) */
function expectQuietConsole(session: Session): void {
  expect(session.consoleErrors.filter((text) => !/Failed to load resource/i.test(text))).toEqual([]);
}

beforeAll(async () => {
  for (const { host, plugins } of HOSTS) {
    sites.set(host, await buildHost(path.join(HOSTS_DIR, host), plugins()));
  }
}, SETUP_TIMEOUT);

afterAll(() => {
  for (const directory of sites.values()) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  sites.clear();
});

describe('[16] 試験の組', () => {
  it('F-004/AC-29 [16] 4 つのページ(react・vue・svelte・dom)× 3 つのブラウザ(chromium・firefox・webkit)の 12 組を回す', () => {
    const pairs = BROWSERS.flatMap(({ engine }) => HOSTS.map(({ host }) => `${host} × ${engine}`));

    expect(HOSTS.map(({ host }) => host)).toEqual(['react', 'vue', 'svelte', 'dom']);
    expect(BROWSERS.map(({ engine }) => engine)).toEqual(['chromium', 'firefox', 'webkit']);
    expect(new Set(pairs).size).toBe(12);
    for (const { host } of HOSTS) expect(fs.existsSync(path.join(sites.get(host) ?? '', 'index.html')), host).toBe(true);
  });
});

describe('[17] ページは、包んだストアを展開するだけで、読み替えも購読も自分ではしていない', () => {
  /** The names a page would need to write to translate the keys of the handlers by itself */
  const TRANSLATED = ['onKeydown', 'onDblclick', 'onkeydown', 'ondblclick', 'onclick'];
  /** The exports of the adapters a page had to call by itself before `useFiletto` */
  const FORMER = ['toVueProps', 'toSvelteProps', 'useFilettoStore', 'toReadable'];
  /** The runes of Svelte: they start with `$`, and are not references to a store */
  const RUNES = ['$state', '$derived', '$effect', '$props', '$bindable', '$inspect', '$host'];

  it.each([
    { host: 'vue', from: '@filetto/vue' },
    { host: 'svelte', from: '@filetto/svelte' },
  ])(
    'F-004/AC-31 F-004/AC-32 [17] $host のページのソースは、$from の useFiletto を import していて、読み替えの関数・購読の関数・読み替えた後の名前・$ で始まるストアの参照を含まない',
    ({ host, from }) => {
      const files = filesBelow(path.join(HOSTS_DIR, host));
      expect(files.length).toBeGreaterThan(0);
      const sources = files.map((file) => ({ file: path.basename(file), code: fs.readFileSync(file, 'utf8') }));

      const imported = new RegExp(`import\\s*\\{[^}]*\\buseFiletto\\b[^}]*\\}\\s*from\\s*['"]${from}['"]`);
      expect(sources.filter(({ code }) => imported.test(code)).map(({ file }) => file)).not.toEqual([]);

      for (const { file, code } of sources) {
        for (const name of FORMER) expect(code.includes(name), `${file} が ${name} を含む`).toBe(false);

        // The page's own buttons (go-missing・load-trash) register their handler with the attribute `onclick={…}` of Svelte.
        // That is not a translation of a key of the core, so the attribute itself is left out of the search.
        const searched = code.replaceAll('onclick={', '');
        for (const name of TRANSLATED) expect(searched.includes(name), `${file} が ${name} を含む`).toBe(false);

        if (host === 'svelte') {
          // `$name` reads a store in a Svelte component (`${…}` of a template literal does not match)
          const references = (code.match(/\$[A-Za-z_][A-Za-z0-9_]*/g) ?? []).filter((name) => !RUNES.includes(name));
          expect(references, `${file} が $ で始まるストアの参照を含む`).toEqual([]);
        }
      }
    },
  );
});

describe.each(BROWSERS)('$engine', ({ engine, type }) => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await type.launch();
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await browser?.close();
  });

  describe.each(HOSTS)('$host のページ', ({ host }) => {
    let session: Session;

    // Every test starts from a fresh source directory, a fresh server and a freshly opened page
    beforeEach(async () => {
      const siteDir = sites.get(host);
      if (siteDir === undefined) throw new Error(`${host} のページをまとめられていません`);
      const stack = await startStack({ siteDir, files: FILES });
      const context = await browser.newContext();
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text());
      });
      page.on('pageerror', (error) => {
        consoleErrors.push(`uncaught: ${error.message}`);
      });
      session = { stack, context, page, consoleErrors };
      await page.goto(`${stack.origin}/`);
    }, SETUP_TIMEOUT);

    afterEach(async () => {
      await session?.context.close();
      await session?.stack.close();
    }, SETUP_TIMEOUT);

    it(
      `F-004/AC-12 F-004/AC-29 [10] ${host} × ${engine}: 開いた後、一覧に a.txt・b.txt・sub の行が描かれる`,
      async () => {
        const { page } = session;

        await expectDocsListed(page);
        await expect.poll(() => textOf(page, 'error'), WAIT).toBe('');

        expectQuietConsole(session);
      },
      TEST_TIMEOUT,
    );

    it(
      `F-004/AC-12 F-004/AC-29 [11] ${host} × ${engine}: sub の行のダブルクリックで一覧が c.txt だけになり、パンくずに sub が現れ、up で元に戻る`,
      async () => {
        const { page } = session;
        await expectDocsListed(page);
        expect(await crumbNames(page)).not.toContain('sub');

        await rowOf(page, 'sub').locator('[data-testid="name"]').dblclick();

        await expect.poll(() => rowNames(page), WAIT).toEqual(['c.txt']);
        await expect.poll(() => crumbNames(page), WAIT).toContain('sub');

        await byTestId(page, 'up').click();

        await expectDocsListed(page);
        await expect.poll(() => crumbNames(page), WAIT).not.toContain('sub');

        expectQuietConsole(session);
      },
      TEST_TIMEOUT,
    );

    it(
      `F-004/AC-12 F-004/AC-29 [12] ${host} × ${engine}: remove で行と原本のファイルが消えてゴミ箱に 1 つ在り、load-trash で項目が描かれ、restore で項目が消えて原本へ戻る`,
      async () => {
        const { page, stack } = session;
        const original = path.join(stack.sourceDir, 'docs', 'a.txt');
        await expectDocsListed(page);
        expect(fs.existsSync(original)).toBe(true);

        await byTestId(rowOf(page, 'a.txt'), 'remove').click();

        await expect.poll(() => rowNames(page), WAIT).toEqual(['b.txt', 'sub']);
        await expect.poll(() => fs.existsSync(original), WAIT).toBe(false);
        await expect.poll(() => filesBelow(stack.trashDir).length, WAIT).toBe(1);

        await byTestId(page, 'load-trash').click();

        await expect.poll(() => trashPaths(page), WAIT).toEqual(['docs/a.txt']);
        await expect.poll(() => byTestId(page, 'trash').locator('> li [data-testid="remaining-days"]').count(), WAIT).toBe(1);

        await byTestId(page, 'trash').locator('> li').locator('[data-testid="restore"]').click();

        await expect.poll(() => trashPaths(page), WAIT).toEqual([]);
        await expect.poll(() => fs.existsSync(original), WAIT).toBe(true);
        expect(fs.readFileSync(original, 'utf8')).toBe('alpha');

        expectQuietConsole(session);
      },
      TEST_TIMEOUT,
    );

    it(
      `F-004/AC-12 F-004/AC-29 [13] ${host} × ${engine}: 一覧にフォーカスを置いて ArrowDown を押すたびに、選ばれた行の aria-selected が "true" になり、一覧の aria-activedescendant がその行の id になる`,
      async () => {
        const { page } = session;
        await expectDocsListed(page);
        const list = byTestId(page, 'list');
        const first = rowsOf(page).nth(0);
        const second = rowsOf(page).nth(1);
        const firstId = await first.getAttribute('id');
        const secondId = await second.getAttribute('id');
        expect(firstId).toBeTruthy();
        expect(secondId).toBeTruthy();
        expect(secondId).not.toBe(firstId);

        await list.focus();
        await page.keyboard.press('ArrowDown');

        await expect.poll(() => first.getAttribute('aria-selected'), WAIT).toBe('true');
        await expect.poll(() => list.getAttribute('aria-activedescendant'), WAIT).toBe(firstId);

        await page.keyboard.press('ArrowDown');

        await expect.poll(() => second.getAttribute('aria-selected'), WAIT).toBe('true');
        await expect.poll(() => first.getAttribute('aria-selected'), WAIT).toBe('false');
        await expect.poll(() => list.getAttribute('aria-activedescendant'), WAIT).toBe(secondId);

        expectQuietConsole(session);
      },
      TEST_TIMEOUT,
    );

    it.runIf(host === 'dom')(
      `F-004/AC-12 F-004/AC-29 [14] ${host} × ${engine}: applyProps が、文字列・数値・aria- の真偽・それ以外の真偽の属性を約束どおりに当てる`,
      async () => {
        const { page } = session;
        await expectDocsListed(page);
        const list = byTestId(page, 'list');
        const up = byTestId(page, 'up');

        // rows: role・data-kind・id
        const file = rowOf(page, 'a.txt');
        const directory = rowOf(page, 'sub');
        expect(await file.getAttribute('role')).toBe('option');
        expect(await file.getAttribute('data-kind')).toBe('file');
        expect(await file.getAttribute('id')).toBeTruthy();
        expect(await directory.getAttribute('role')).toBe('option');
        expect(await directory.getAttribute('data-kind')).toBe('directory');
        expect(await directory.getAttribute('id')).toBeTruthy();
        expect(await directory.getAttribute('id')).not.toBe(await file.getAttribute('id'));

        // the list: role・tabindex・aria-busy
        expect(await list.getAttribute('role')).toBe('listbox');
        expect(await list.getAttribute('tabindex')).toBe('0');
        await expect.poll(() => list.getAttribute('aria-busy'), WAIT).toBe('false');

        // not at the root: no `disabled`, aria-disabled="false"
        await expect.poll(() => up.getAttribute('aria-disabled'), WAIT).toBe('false');
        expect(await up.getAttribute('disabled')).toBeNull();

        await up.click();

        // at the root: an empty `disabled`, aria-disabled="true"
        await expect.poll(() => rowNames(page), WAIT).toEqual(['docs']);
        await expect.poll(() => textOf(page, 'loading'), WAIT).toBe('false');
        await expect.poll(() => up.getAttribute('aria-disabled'), WAIT).toBe('true');
        expect(await up.getAttribute('disabled')).toBe('');
        await expect.poll(() => list.getAttribute('aria-busy'), WAIT).toBe('false');

        expectQuietConsole(session);
      },
      TEST_TIMEOUT,
    );

    it(
      `F-004/AC-12 F-004/AC-29 [15] ${host} × ${engine}: 存在しないディレクトリへ移動する操作の後、error に not-found が出て、一覧は直前のまま`,
      async () => {
        const { page } = session;
        await expectDocsListed(page);

        await byTestId(page, 'go-missing').click();

        await expect.poll(() => textOf(page, 'error'), WAIT).toBe('not-found');
        await expect.poll(() => textOf(page, 'loading'), WAIT).toBe('false');
        expect(await rowNames(page)).toEqual(DOCS);

        expectQuietConsole(session);
      },
      TEST_TIMEOUT,
    );
  });
});
