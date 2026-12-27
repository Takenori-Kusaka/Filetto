// 見本のアプリ(examples/react-customize)を、実物の Filetto のサーバーにつないで、chromium・firefox・webkit の
// それぞれで確かめる。コアとアダプタを変えずに行える 6 つのカスタマイズ(F-004 基準 28)と、3 つのブラウザでの実行(基準 29)。
import * as fs from 'node:fs';
import * as path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium, firefox, webkit } from 'playwright';
import type { Browser, BrowserContext, BrowserType, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildHost, startStack } from './harness.js';
import type { Stack } from './harness.js';

const EXAMPLE_DIR = path.resolve(import.meta.dirname, '../../examples/react-customize');
const SETUP_TIMEOUT = 120_000;
const TEST_TIMEOUT = 60_000;
/** How long a change of the screen (or of the directories) is awaited */
const WAIT = { timeout: 20_000 };

const BROWSERS: ReadonlyArray<{ engine: string; type: BrowserType }> = [
  { engine: 'chromium', type: chromium },
  { engine: 'firefox', type: firefox },
  { engine: 'webkit', type: webkit },
];

const FILES: Readonly<Record<string, string>> = {
  'docs/a.txt': 'alpha',
  'docs/b.txt': 'bravo!',
  'docs/c.txt': 'c',
  'docs/d.txt': 'delta',
  'docs/sub/e.txt': 'echo',
};

/** The names of the rows of `docs`, sorted */
const DOCS = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'sub'];

const TOGGLES = ['toggle-theme', 'toggle-stripes', 'toggle-cards', 'toggle-breadcrumbs', 'toggle-app-button', 'toggle-locale', 'toggle-tailwind'] as const;
type Toggle = (typeof TOGGLES)[number];

const STRIPE = 'rgb(243, 244, 246)';

/** The directory of the built page (built once) */
let siteDir: string | undefined;

interface Session {
  readonly stack: Stack;
  readonly context: BrowserContext;
  readonly page: Page;
  /** Console output of the type `error`, and uncaught errors of the page */
  readonly consoleErrors: string[];
}

function byTestId(scope: Page | Locator, testId: string): Locator {
  return scope.locator(`[data-testid="${testId}"]`);
}

/** The rows of the list, in the order of the DOM */
function rowsOf(page: Page): Locator {
  return byTestId(byTestId(page, 'list'), 'row');
}

function rowOf(page: Page, name: string): Locator {
  return rowsOf(page).filter({ has: page.locator('[data-testid="name"]', { hasText: new RegExp(`^\\s*${name.replaceAll('.', '\\.')}\\s*$`) }) });
}

/** The names of the rows of the list, sorted */
async function rowNames(page: Page): Promise<string[]> {
  const names = await rowsOf(page).locator('[data-testid="name"]').allTextContents();
  return names.map((name) => name.trim()).sort();
}

async function textOf(scope: Page | Locator, testId: string): Promise<string> {
  return ((await byTestId(scope, testId).textContent()) ?? '').trim();
}

/** The window of the page, as far as these tests read it (the DOM types are not part of this project's `lib`) */
interface StyleWindow {
  getComputedStyle(element: unknown): { getPropertyValue(property: string): string };
}

/** The computed style of the single element of the locator */
function styleOf(locator: Locator, property: string): Promise<string> {
  return locator.evaluate((element, name) => (globalThis as unknown as StyleWindow).getComputedStyle(element).getPropertyValue(name), property);
}

/** The computed style of every element of the locator, in the order of the DOM */
function stylesOf(locator: Locator, property: string): Promise<string[]> {
  return locator.evaluateAll(
    (elements, name) => elements.map((element) => (globalThis as unknown as StyleWindow).getComputedStyle(element).getPropertyValue(name)),
    property,
  );
}

/** The classes of every element of the locator, in the order of the DOM */
async function classesOf(locator: Locator): Promise<string[][]> {
  const values = await locator.evaluateAll((elements) => elements.map((element) => (element as { getAttribute(name: string): string | null }).getAttribute('class') ?? ''));
  return values.map((value) => value.split(/\s+/).filter((name) => name !== ''));
}

/** Waits until the page shows the listing of `docs` */
async function expectDocsListed(page: Page): Promise<void> {
  await expect.poll(() => rowNames(page), WAIT).toEqual(DOCS);
}

/** Presses a toggle button once, and waits until its aria-pressed has flipped to `pressed` */
async function press(page: Page, toggle: Toggle, pressed: boolean): Promise<void> {
  const button = byTestId(page, toggle);
  expect(await button.getAttribute('aria-pressed'), `${toggle} の押す前`).toBe(String(!pressed));
  await button.click();
  await expect.poll(() => button.getAttribute('aria-pressed'), WAIT).toBe(String(pressed));
}

/** No console output of the type `error` and no uncaught error (failed requests the scenario expects, such as a 404, are left out) */
function expectQuietConsole(session: Session): void {
  expect(session.consoleErrors.filter((text) => !/Failed to load resource/i.test(text))).toEqual([]);
}

beforeAll(async () => {
  siteDir = await buildHost(EXAMPLE_DIR, [react(), tailwindcss()]);
}, SETUP_TIMEOUT);

afterAll(() => {
  if (siteDir !== undefined) fs.rmSync(siteDir, { recursive: true, force: true, maxRetries: 5 });
  siteDir = undefined;
});

describe('試験の組', () => {
  it('F-004/AC-28 F-004/AC-29 見本のアプリのページを 1 回まとめ、3 つのブラウザ(chromium・firefox・webkit)で回す', () => {
    expect(BROWSERS.map(({ engine }) => engine)).toEqual(['chromium', 'firefox', 'webkit']);
    expect(fs.existsSync(path.join(siteDir ?? '', 'index.html'))).toBe(true);
  });
});

describe.each(BROWSERS)('$engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session;

  beforeAll(async () => {
    browser = await type.launch();
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await browser?.close();
  });

  // Every test starts from a fresh source directory, a fresh server and a freshly opened page
  beforeEach(async () => {
    if (siteDir === undefined) throw new Error('見本のアプリのページをまとめられていません');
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
    `F-004/AC-28 F-004/AC-29 ${engine}: 開いた後、一覧(listbox)に docs の 5 つの行(option)が描かれ、切り替えのボタンは全部 aria-pressed="false"、誤りの文言は空`,
    async () => {
      const { page } = session;

      await expectDocsListed(page);

      expect(await byTestId(page, 'list').getAttribute('role')).toBe('listbox');
      expect(await rowsOf(page).evaluateAll((rows) => rows.map((row) => (row as { getAttribute(name: string): string | null }).getAttribute('role')))).toEqual(
        DOCS.map(() => 'option'),
      );
      for (const toggle of TOGGLES) expect(await byTestId(page, toggle).getAttribute('aria-pressed'), toggle).toBe('false');
      expect(await textOf(page, 'error')).toBe('');
      expect(await byTestId(byTestId(page, 'toolbar'), 'up').count()).toBe(1);
      // the button of the removal is on the rows of the files only
      for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) expect(await byTestId(rowOf(page, name), 'remove').count(), name).toBe(1);
      expect(await byTestId(rowOf(page, 'sub'), 'remove').count()).toBe(0);

      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-28 F-004/AC-29 (a) ${engine}: toggle-theme が切のとき light(背景 白・行の padding-top 8px・system-ui)、入のとき contrast(背景 rgb(17, 24, 39)・2px・monospace)、もう一度押すと light へ戻る`,
    async () => {
      const { page } = session;
      const app = byTestId(page, 'app');
      await expectDocsListed(page);

      const expectLight = async (): Promise<void> => {
        await expect.poll(() => app.getAttribute('data-theme'), WAIT).toBe('light');
        await expect.poll(() => styleOf(app, 'background-color'), WAIT).toBe('rgb(255, 255, 255)');
        await expect.poll(() => stylesOf(rowsOf(page), 'padding-top'), WAIT).toEqual(DOCS.map(() => '8px'));
        await expect.poll(() => styleOf(app, 'font-family'), WAIT).toContain('system-ui');
      };

      await expectLight();

      await press(page, 'toggle-theme', true);

      await expect.poll(() => app.getAttribute('data-theme'), WAIT).toBe('contrast');
      await expect.poll(() => styleOf(app, 'background-color'), WAIT).toBe('rgb(17, 24, 39)');
      await expect.poll(() => stylesOf(rowsOf(page), 'padding-top'), WAIT).toEqual(DOCS.map(() => '2px'));
      await expect.poll(() => styleOf(app, 'font-family'), WAIT).toContain('monospace');

      await press(page, 'toggle-theme', false);

      await expectLight();

      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-28 F-004/AC-29 (b) ${engine}: toggle-stripes が入のとき、DOM の順で 2・4 番目の行の背景が ${STRIPE}、1・3 番目は違い、最後の行だけ border-bottom-width が 3px。切のとき、どちらも当たらない`,
    async () => {
      const { page } = session;
      const rows = rowsOf(page);
      await expectDocsListed(page);

      const expectPlain = async (): Promise<void> => {
        await expect.poll(async () => (await stylesOf(rows, 'background-color')).includes(STRIPE), WAIT).toBe(false);
        await expect.poll(async () => (await stylesOf(rows, 'border-bottom-width')).at(-1), WAIT).not.toBe('3px');
        expect(await rows.count()).toBe(DOCS.length);
      };

      await expectPlain();

      await press(page, 'toggle-stripes', true);

      await expect
        .poll(async () => {
          const colors = await stylesOf(rows, 'background-color');
          return [colors[1], colors[3]];
        }, WAIT)
        .toEqual([STRIPE, STRIPE]);
      const colors = await stylesOf(rows, 'background-color');
      expect(colors).toHaveLength(DOCS.length);
      expect(colors[0]).not.toBe(STRIPE);
      expect(colors[2]).not.toBe(STRIPE);
      await expect.poll(async () => (await stylesOf(rows, 'border-bottom-width')).at(-1), WAIT).toBe('3px');
      const widths = await stylesOf(rows, 'border-bottom-width');
      expect(widths).toHaveLength(DOCS.length);
      expect(widths.slice(0, -1)).not.toContain('3px');

      await press(page, 'toggle-stripes', false);

      await expectPlain();

      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-28 F-004/AC-29 (c) ${engine}: toggle-cards が入のとき、各行の中に card・card-icon(DIR / FILE)・card-size(a.txt 5 B・b.txt 6 B・c.txt 1 B・ディレクトリは空)が在り、切のとき card はどこにも無い`,
    async () => {
      const { page } = session;
      await expectDocsListed(page);
      expect(await byTestId(page, 'card').count()).toBe(0);

      await press(page, 'toggle-cards', true);

      await expect.poll(() => byTestId(rowsOf(page), 'card').count(), WAIT).toBe(DOCS.length);
      await expectDocsListed(page);
      for (const name of DOCS) {
        const card = byTestId(rowOf(page, name), 'card');
        expect(await card.count(), name).toBe(1);
        expect(await textOf(card, 'card-icon'), name).toBe(name === 'sub' ? 'DIR' : 'FILE');
        expect(await byTestId(card, 'card-size').count(), name).toBe(1);
      }
      expect(await textOf(byTestId(rowOf(page, 'a.txt'), 'card'), 'card-size')).toBe('5 B');
      expect(await textOf(byTestId(rowOf(page, 'b.txt'), 'card'), 'card-size')).toBe('6 B');
      expect(await textOf(byTestId(rowOf(page, 'c.txt'), 'card'), 'card-size')).toBe('1 B');
      expect(await textOf(byTestId(rowOf(page, 'sub'), 'card'), 'card-size')).toBe('');

      await press(page, 'toggle-cards', false);

      await expect.poll(() => byTestId(page, 'card').count(), WAIT).toBe(0);
      await expectDocsListed(page);

      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-28 F-004/AC-29 (c) ${engine}: toggle-cards が入のままでも、行は role="option" を保ち、sub の行のダブルクリックで一覧が e.txt だけになる`,
    async () => {
      const { page } = session;
      await expectDocsListed(page);

      await press(page, 'toggle-cards', true);

      await expect.poll(() => byTestId(rowsOf(page), 'card').count(), WAIT).toBe(DOCS.length);
      for (const name of DOCS) expect(await rowOf(page, name).getAttribute('role'), name).toBe('option');

      await byTestId(rowOf(page, 'sub'), 'name').dblclick();

      await expect.poll(() => rowNames(page), WAIT).toEqual(['e.txt']);
      expect(await byTestId(page, 'toggle-cards').getAttribute('aria-pressed')).toBe('true');
      await expect.poll(() => byTestId(rowOf(page, 'e.txt'), 'card').count(), WAIT).toBe(1);
      expect(await rowOf(page, 'e.txt').getAttribute('role')).toBe('option');
      expect(await textOf(byTestId(rowOf(page, 'e.txt'), 'card'), 'card-icon')).toBe('FILE');

      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-28 F-004/AC-29 (d) ${engine}: toggle-breadcrumbs が切のとき breadcrumbs が在って docs を含み、入のとき DOM に無い。消しても、一覧と up は働く`,
    async () => {
      const { page } = session;
      await expectDocsListed(page);
      expect(await byTestId(page, 'breadcrumbs').count()).toBe(1);
      expect(await textOf(page, 'breadcrumbs')).toContain('docs');

      await press(page, 'toggle-breadcrumbs', true);

      await expect.poll(() => byTestId(page, 'breadcrumbs').count(), WAIT).toBe(0);
      await expectDocsListed(page);

      await byTestId(rowOf(page, 'sub'), 'name').dblclick();

      await expect.poll(() => rowNames(page), WAIT).toEqual(['e.txt']);
      expect(await byTestId(page, 'breadcrumbs').count()).toBe(0);

      await byTestId(byTestId(page, 'toolbar'), 'up').click();

      await expectDocsListed(page);
      expect(await byTestId(page, 'breadcrumbs').count()).toBe(0);

      await press(page, 'toggle-breadcrumbs', false);

      await expect.poll(() => byTestId(page, 'breadcrumbs').count(), WAIT).toBe(1);
      await expect.poll(() => textOf(page, 'breadcrumbs'), WAIT).toContain('docs');

      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-28 F-004/AC-29 (d) ${engine}: toggle-app-button が入のとき、ツールバーの中に app-button が在り、押すたびに app-button-count が 0 から 1 ずつ増える。切のとき app-button は無い`,
    async () => {
      const { page } = session;
      const toolbar = byTestId(page, 'toolbar');
      await expectDocsListed(page);
      expect(await byTestId(page, 'app-button').count()).toBe(0);

      await press(page, 'toggle-app-button', true);

      await expect.poll(() => byTestId(toolbar, 'app-button').count(), WAIT).toBe(1);
      await expect.poll(() => textOf(page, 'app-button-count'), WAIT).toBe('0');

      await byTestId(toolbar, 'app-button').click();
      await expect.poll(() => textOf(page, 'app-button-count'), WAIT).toBe('1');

      await byTestId(toolbar, 'app-button').click();
      await expect.poll(() => textOf(page, 'app-button-count'), WAIT).toBe('2');

      // the button of the app sits beside the ones of the core, which stay
      expect(await byTestId(toolbar, 'up').count()).toBe(1);
      expect(await rowNames(page)).toEqual(DOCS);

      await press(page, 'toggle-app-button', false);

      await expect.poll(() => byTestId(page, 'app-button').count(), WAIT).toBe(0);

      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-28 F-004/AC-29 (e) ${engine}: toggle-locale が切のとき ja(上へ・削除・見つかりません)、入のとき en(Up・Delete・Not found)`,
    async () => {
      const { page } = session;
      const app = byTestId(page, 'app');
      const up = byTestId(byTestId(page, 'toolbar'), 'up');
      const removes = byTestId(rowsOf(page), 'remove');
      await expectDocsListed(page);

      expect(await app.getAttribute('data-locale')).toBe('ja');
      expect(((await up.textContent()) ?? '').trim()).toBe('上へ');
      expect((await removes.allTextContents()).map((text) => text.trim())).toEqual(['削除', '削除', '削除', '削除']);

      await press(page, 'toggle-locale', true);

      await expect.poll(() => app.getAttribute('data-locale'), WAIT).toBe('en');
      await expect.poll(async () => ((await up.textContent()) ?? '').trim(), WAIT).toBe('Up');
      await expect.poll(async () => (await removes.allTextContents()).map((text) => text.trim()), WAIT).toEqual(['Delete', 'Delete', 'Delete', 'Delete']);
      expect(await textOf(page, 'error')).toBe('');

      await byTestId(page, 'go-missing').click();

      await expect.poll(() => textOf(page, 'error'), WAIT).toBe('Not found');

      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-28 F-004/AC-29 (e) ${engine}: ja のまま go-missing を押すと error が「見つかりません」になり、誤りが出ている間に切り替えると、その場で Not found へ、戻すと「見つかりません」へ替わる`,
    async () => {
      const { page } = session;
      const app = byTestId(page, 'app');
      await expectDocsListed(page);
      expect(await textOf(page, 'error')).toBe('');

      await byTestId(page, 'go-missing').click();

      await expect.poll(() => textOf(page, 'error'), WAIT).toBe('見つかりません');

      await press(page, 'toggle-locale', true);

      await expect.poll(() => textOf(page, 'error'), WAIT).toBe('Not found');
      expect(await app.getAttribute('data-locale')).toBe('en');

      await press(page, 'toggle-locale', false);

      await expect.poll(() => textOf(page, 'error'), WAIT).toBe('見つかりません');
      expect(await app.getAttribute('data-locale')).toBe('ja');

      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-28 F-004/AC-29 (f) ${engine}: toggle-tailwind が入のとき、行が flex(display: flex)、remove が rounded(角 4px)、crumb が font-semibold(太さ 600)。切のとき、行の display は flex でなく、これらのクラスを持たない`,
    async () => {
      const { page } = session;
      const rows = rowsOf(page);
      const removes = byTestId(rows, 'remove');
      const crumbs = byTestId(byTestId(page, 'breadcrumbs'), 'crumb');
      await expectDocsListed(page);
      await expect.poll(() => crumbs.count(), WAIT).toBeGreaterThan(0);

      const expectWithout = async (): Promise<void> => {
        await expect.poll(async () => (await classesOf(rows)).some((names) => names.includes('flex')), WAIT).toBe(false);
        await expect.poll(async () => (await classesOf(removes)).some((names) => names.includes('rounded')), WAIT).toBe(false);
        await expect.poll(async () => (await classesOf(crumbs)).some((names) => names.includes('font-semibold')), WAIT).toBe(false);
        await expect.poll(async () => (await stylesOf(rows, 'display')).includes('flex'), WAIT).toBe(false);
        expect(await rows.count()).toBe(DOCS.length);
      };

      await expectWithout();

      await press(page, 'toggle-tailwind', true);

      await expect.poll(async () => (await classesOf(rows)).map((names) => names.includes('flex')), WAIT).toEqual(DOCS.map(() => true));
      await expect.poll(() => stylesOf(rows, 'display'), WAIT).toEqual(DOCS.map(() => 'flex'));

      await expect.poll(async () => (await classesOf(removes)).map((names) => names.includes('rounded')), WAIT).toEqual([true, true, true, true]);
      await expect.poll(() => stylesOf(removes, 'border-top-left-radius'), WAIT).toEqual(['4px', '4px', '4px', '4px']);

      const crumbCount = await crumbs.count();
      expect(crumbCount).toBeGreaterThan(0);
      await expect.poll(async () => (await classesOf(crumbs)).map((names) => names.includes('font-semibold')), WAIT).toEqual(Array.from({ length: crumbCount }, () => true));
      await expect.poll(() => stylesOf(crumbs, 'font-weight'), WAIT).toEqual(Array.from({ length: crumbCount }, () => '600'));

      await press(page, 'toggle-tailwind', false);

      await expectWithout();

      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-28 F-004/AC-29 組み合わせ ${engine}: 6 つ(7 つの切り替え)を全部入にしても、一覧の 5 つの行が描かれ、a.txt の remove で行が消えて、原本ディレクトリからファイルが無くなる`,
    async () => {
      const { page, stack } = session;
      const app = byTestId(page, 'app');
      const original = path.join(stack.sourceDir, 'docs', 'a.txt');
      await expectDocsListed(page);
      expect(fs.existsSync(original)).toBe(true);

      for (const toggle of TOGGLES) await press(page, toggle, true);

      for (const toggle of TOGGLES) expect(await byTestId(page, toggle).getAttribute('aria-pressed'), toggle).toBe('true');
      await expectDocsListed(page);
      // every customization is in effect at once
      await expect.poll(() => app.getAttribute('data-theme'), WAIT).toBe('contrast');
      await expect.poll(() => app.getAttribute('data-locale'), WAIT).toBe('en');
      await expect.poll(() => styleOf(app, 'background-color'), WAIT).toBe('rgb(17, 24, 39)');
      await expect.poll(async () => (await stylesOf(rowsOf(page), 'border-bottom-width')).at(-1), WAIT).toBe('3px');
      await expect.poll(() => byTestId(rowsOf(page), 'card').count(), WAIT).toBe(DOCS.length);
      await expect.poll(() => byTestId(page, 'breadcrumbs').count(), WAIT).toBe(0);
      await expect.poll(() => byTestId(byTestId(page, 'toolbar'), 'app-button').count(), WAIT).toBe(1);
      await expect.poll(async () => ((await byTestId(rowOf(page, 'a.txt'), 'remove').textContent()) ?? '').trim(), WAIT).toBe('Delete');
      await expect.poll(() => stylesOf(rowsOf(page), 'display'), WAIT).toEqual(DOCS.map(() => 'flex'));

      await byTestId(rowOf(page, 'a.txt'), 'remove').click();

      await expect.poll(() => rowNames(page), WAIT).toEqual(['b.txt', 'c.txt', 'd.txt', 'sub']);
      await expect.poll(() => fs.existsSync(original), WAIT).toBe(false);
      expect(await textOf(page, 'error')).toBe('');

      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );
});
