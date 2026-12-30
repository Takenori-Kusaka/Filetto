// 参照実装(web/ をまとめた画面。Filetto のサーバーがベースパスの直下で配る)を、実物のサーバーにつないで、
// 直結と、逆プロキシのサブパス(/filetto/)の 2 つの開き方で、chromium・firefox・webkit のそれぞれで確かめる
// (F-004 基準 22・26・27・29。F-006 の画面にも適用する)。
// 領域は role とアクセシブルな名前で、一覧の項目は data-path(原本からの相対パス)で引く。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import type { Browser, BrowserContext, BrowserType, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildHost, startStack } from './harness.js';
import type { Stack } from './harness.js';

const WEB_DIR = path.resolve(import.meta.dirname, '../../web');
const SETUP_TIMEOUT = 120_000;
const TEST_TIMEOUT = 60_000;
/** How long a change of the screen is awaited */
const WAIT = { timeout: 20_000 };
/** How many times an arrow key is pressed at most while looking for an item */
const MAX_PRESSES = 10;
/** How many times Tab, or Shift+Tab, is pressed at most while looking for a focus target (the screen has more controls than the lists) */
const MAX_TABS = 40;

const BROWSERS: ReadonlyArray<{ engine: string; type: BrowserType }> = [
  { engine: 'chromium', type: chromium },
  { engine: 'firefox', type: firefox },
  { engine: 'webkit', type: webkit },
];

/** The file whose name holds the 5 characters `&amp;` */
const AMP_NAME = 'a&amp;b.txt';

const FILES: Readonly<Record<string, string>> = {
  'readme.txt': 'readme',
  'docs/a.txt': 'alpha',
  'docs/b.txt': 'bravo',
  'docs/sub/c.txt': 'charlie',
  [AMP_NAME]: 'ampersand',
};

const ROOT = ['docs', 'readme.txt', AMP_NAME];
const DOCS = ['docs/a.txt', 'docs/b.txt', 'docs/sub'];
const SUB = ['docs/sub/c.txt'];

/**
 * The servers of this file do not take documents in, so they answer 503 to the preview of a selected file (its text or its content).
 * Only that failure is left out of the checks
 */
const PREVIEW_URL = /\/api\/documents\/[^/]+\/(?:text|content|pdf|thumbnail)(?:\?|$)/;

type Opening = 'direct' | 'proxy';

const OPENINGS: ReadonlyArray<{ opening: Opening; label: string }> = [
  { opening: 'direct', label: '直結' },
  { opening: 'proxy', label: '逆プロキシのサブパス' },
];

interface Seen {
  readonly url: string;
  readonly status: number;
  readonly resourceType: string;
}

interface Session {
  readonly stack: Stack;
  readonly context: BrowserContext;
  readonly page: Page;
  /** Console output of the type `error`, and uncaught errors of the page */
  readonly consoleErrors: string[];
  /** Every URL the page requested */
  readonly requested: string[];
  /** Every response the page received */
  readonly responses: Seen[];
  /** Requests that ended without a response (connection failures) */
  readonly failedRequests: string[];
}

/** The directory of the built screen (built once) */
let uiDir = '';
/** The directory of the page of the user's app: one empty index.html */
let siteDir = '';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pageUrl(stack: Stack, opening: Opening): string {
  return opening === 'direct' ? `${stack.apiOrigin}/` : `${stack.origin}/filetto/`;
}

/** The list of the items, in the display of the details */
function itemsOf(page: Page): Locator {
  return page.getByRole('grid', { name: '項目', exact: true });
}

/** The item of the list, by its path from the source directory */
function itemOf(page: Page, itemPath: string): Locator {
  return itemsOf(page).locator(`[data-path=${JSON.stringify(itemPath)}]`);
}

/** The texts of the cells of the item: 名前・更新日時・種類・サイズ */
async function cellsOf(page: Page, itemPath: string): Promise<string[]> {
  return (await itemOf(page, itemPath).getByRole('gridcell').allInnerTexts()).map((text) => text.trim());
}

const nameOf = (itemPath: string): string => itemPath.slice(itemPath.lastIndexOf('/') + 1);

/** The paths of the items, sorted. An item whose first cell does not start with its name is reported with that text */
async function shownItems(page: Page): Promise<string[]> {
  const found = await itemsOf(page)
    .locator('[data-path]')
    .evaluateAll((items) => items.map((item) => ({ path: item.getAttribute('data-path') ?? '', name: (item.querySelector('[role="gridcell"]')?.textContent ?? '').trim() })));
  return found.map(({ path: itemPath, name }) => (name.startsWith(nameOf(itemPath)) ? itemPath : `${itemPath}(表示は「${name}」)`)).sort();
}

/** Waits until the list has exactly one item for each of the paths, shown with its name, and no other item */
async function expectItems(page: Page, paths: readonly string[]): Promise<void> {
  await expect.poll(() => shownItems(page), WAIT).toEqual([...paths].sort());
}

function folderOf(page: Page, folder: string): Locator {
  return page.getByRole('tree', { name: 'フォルダー', exact: true }).locator(`[data-folder=${JSON.stringify(folder)}]`);
}

function crumbsOf(page: Page): Locator {
  return page.getByRole('navigation', { name: 'アドレス バー', exact: true });
}

function crumbOf(page: Page, name: string): Locator {
  return crumbsOf(page).getByRole('button', { name, exact: true });
}

function upOf(page: Page): Locator {
  return page.getByRole('button', { name: '上へ', exact: true });
}

function refreshOf(page: Page): Locator {
  return page.getByRole('button', { name: '最新の情報に更新', exact: true });
}

/** The texts of the elements of role="alert" that are not empty, joined ('' while nothing is reported) */
async function alertText(page: Page): Promise<string> {
  return (await page.locator('[role="alert"]').allTextContents())
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .join('\n');
}

/** Whether the focus is on the list, or on something in it */
async function listHasFocus(page: Page): Promise<boolean> {
  return await itemsOf(page).evaluate((list) => list.contains(document.activeElement));
}

/** The path of the item the keyboard is on: the focused one, or the one aria-activedescendant points to */
async function activeItem(page: Page): Promise<string | null> {
  return await page.evaluate(() => {
    const focused = document.activeElement;
    const pointed = focused?.getAttribute('aria-activedescendant');
    const target = pointed ? document.getElementById(pointed) : focused;
    return target?.closest('[data-path]')?.getAttribute('data-path') ?? null;
  });
}

async function isFocused(target: Locator): Promise<boolean> {
  return await target.evaluate((element) => element === document.activeElement);
}

async function selectedItems(page: Page): Promise<string[]> {
  return await itemsOf(page)
    .locator('[data-path][aria-selected="true"]')
    .evaluateAll((items) => items.map((item) => item.getAttribute('data-path') ?? ''));
}

/** Presses the key until the condition holds (at most MAX_TABS times). Returns whether it holds */
async function pressUntil(page: Page, key: string, condition: () => Promise<boolean>): Promise<boolean> {
  if (await condition()) return true;
  for (let pressed = 0; pressed < MAX_TABS; pressed += 1) {
    await page.keyboard.press(key);
    if (await condition()) return true;
  }
  return false;
}

/** Presses ArrowDown to the last item, then ArrowUp, until the item is the only selected one (keyboard only) */
async function selectWithArrows(page: Page, itemPath: string): Promise<void> {
  const isSelected = async (): Promise<boolean> => (await selectedItems(page)).join('\n') === itemPath;
  for (const key of ['ArrowDown', 'ArrowUp']) {
    for (let pressed = 0; pressed < MAX_PRESSES && !(await isSelected()); pressed += 1) {
      const before = await selectedItems(page);
      await page.keyboard.press(key);
      // The selection moves with the key; at the last item it stays where it is
      try {
        await expect.poll(() => selectedItems(page), { timeout: 2_000 }).not.toEqual(before);
      } catch {
        break;
      }
    }
  }
  await expect.poll(() => selectedItems(page), WAIT).toEqual([itemPath]);
  await expect.poll(() => activeItem(page), WAIT).toBe(itemPath);
}

/** Tab, or Shift+Tab, until the target has the focus (at most MAX_TABS times each; keyboard only) */
async function focusWithTab(page: Page, target: Locator): Promise<boolean> {
  if (await pressUntil(page, 'Shift+Tab', () => isFocused(target))) return true;
  // Back to where the search started, then the other way
  for (let pressed = 0; pressed < MAX_TABS; pressed += 1) await page.keyboard.press('Tab');
  return await pressUntil(page, 'Tab', () => isFocused(target));
}

/** Requests that failed: a status of 400 or more, or no response at all */
function failuresOf(session: Session): string[] {
  return [
    ...session.responses.filter((seen) => seen.status >= 400 && !(seen.status === 503 && PREVIEW_URL.test(seen.url))).map((seen) => `${seen.status} ${seen.url}`),
    ...session.failedRequests.map((url) => `failed ${url}`),
  ];
}

/** No console output of the type `error`, and no uncaught error of the page */
function expectQuietConsole(session: Session, options: { ignoreFailedResources?: boolean } = {}): void {
  const errors = options.ignoreFailedResources === true ? session.consoleErrors.filter((text) => !/Failed to load resource/i.test(text)) : session.consoleErrors;
  expect(errors).toEqual([]);
}

async function openSession(browser: Browser): Promise<Session> {
  const stack = await startStack({ siteDir, files: FILES, env: { FILETTO_UI_PATH: uiDir } });
  const context = await browser.newContext();
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  const requested: string[] = [];
  const responses: Seen[] = [];
  const failedRequests: string[] = [];
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const isPreview = /Failed to load resource.*503/i.test(message.text()) && PREVIEW_URL.test(message.location().url);
    if (!isPreview) consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => {
    consoleErrors.push(`uncaught: ${error.message}`);
  });
  page.on('request', (request) => {
    requested.push(request.url());
  });
  page.on('response', (response) => {
    responses.push({ url: response.url(), status: response.status(), resourceType: response.request().resourceType() });
  });
  page.on('requestfailed', (request) => {
    failedRequests.push(request.url());
  });
  return { stack, context, page, consoleErrors, requested, responses, failedRequests };
}

beforeAll(async () => {
  uiDir = await buildHost(WEB_DIR, []);
  siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-e2e-empty-site-'));
  fs.writeFileSync(path.join(siteDir, 'index.html'), '');
}, SETUP_TIMEOUT);

afterAll(() => {
  for (const directory of [uiDir, siteDir]) {
    if (directory !== '') fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe('[11] 試験の組', () => {
  it('F-004/AC-29 [11] 参照実装の画面を 1 回まとめ、3 つのブラウザ(chromium・firefox・webkit)で回す', () => {
    expect(BROWSERS.map(({ engine }) => engine)).toEqual(['chromium', 'firefox', 'webkit']);
    expect(new Set(BROWSERS.map(({ type }) => type.name())).size).toBe(3);
    expect(fs.existsSync(path.join(uiDir, 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(uiDir, 'assets'))).toBe(true);
  });
});

describe.each(BROWSERS)('参照実装 × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session;

  beforeAll(async () => {
    browser = await type.launch();
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await browser?.close();
  });

  // Every test starts from a fresh source directory, a fresh server and a fresh page
  beforeEach(async () => {
    session = await openSession(browser);
  }, SETUP_TIMEOUT);

  afterEach(async () => {
    await session?.context.close();
    await session?.stack.close();
  }, SETUP_TIMEOUT);

  it.each(OPENINGS)(
    `F-004/AC-22 F-004/AC-29 [7] ${engine} × $label: 開くと、最初の画面の一覧に docs・readme.txt・a&amp;b.txt の行が描かれ、ページの要求に失敗が無い`,
    async ({ opening }) => {
      const { page, stack } = session;

      await page.goto(pageUrl(stack, opening));

      await expectItems(page, ROOT);
      expect(await page.title()).toBe('Filetto');
      expect(await page.locator('html').getAttribute('lang')).toBe('ja');
      // docs is a folder and readme.txt is a file: by the tree, and by the cell of the kind
      await expect.poll(() => folderOf(page, 'docs').count(), WAIT).toBe(1);
      expect(await folderOf(page, 'readme.txt').count()).toBe(0);
      const [folderKind, fileKind] = [(await cellsOf(page, 'docs'))[2] ?? '', (await cellsOf(page, 'readme.txt'))[2] ?? ''];
      expect(folderKind).not.toBe('');
      expect(fileKind).not.toBe('');
      expect(folderKind).not.toBe(fileKind);
      // The name is shown as the 5 characters `&amp;`, not as `&`
      expect(await itemOf(page, 'a&b.txt').count()).toBe(0);
      expect(await itemOf(page, AMP_NAME).innerText()).toContain(AMP_NAME);
      expect(await itemsOf(page).innerText()).not.toContain('a&b.txt');
      expect(await alertText(page)).toBe('');

      expect(failuresOf(session)).toEqual([]);
      const ok = (resourceType: string): Seen[] => session.responses.filter((seen) => seen.resourceType === resourceType && seen.status === 200);
      expect(ok('script').length).toBeGreaterThanOrEqual(1);
      expect(ok('stylesheet').length).toBeGreaterThanOrEqual(1);
      if (opening === 'proxy') {
        expect(session.requested.length).toBeGreaterThanOrEqual(1);
        expect(session.requested.filter((url) => !url.startsWith(`${stack.origin}/filetto/`))).toEqual([]);
      }
      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-22 F-004/AC-29 [8] ${engine}: docs のダブルクリックで一覧とパンくずが替わり、パンくずの「書類」と「上へ」でルートへ戻る`,
    async () => {
      const { page, stack } = session;
      await page.goto(pageUrl(stack, 'proxy'));
      await expectItems(page, ROOT);
      expect(await crumbOf(page, '書類').count()).toBe(1);
      expect(await crumbOf(page, 'docs').count()).toBe(0);
      expect(await upOf(page).isDisabled()).toBe(true);

      await itemOf(page, 'docs').dblclick();

      await expectItems(page, DOCS);
      await expect.poll(() => crumbOf(page, 'docs').count(), WAIT).toBe(1);
      await expect.poll(() => crumbOf(page, 'docs').getAttribute('aria-current'), WAIT).toBe('page');
      await expect.poll(() => upOf(page).isDisabled(), WAIT).toBe(false);

      await crumbOf(page, '書類').click();

      await expectItems(page, ROOT);
      await expect.poll(() => crumbOf(page, 'docs').count(), WAIT).toBe(0);
      await expect.poll(() => upOf(page).isDisabled(), WAIT).toBe(true);

      await itemOf(page, 'docs').dblclick();
      await expectItems(page, DOCS);
      await expect.poll(() => upOf(page).isDisabled(), WAIT).toBe(false);

      await upOf(page).click();

      await expectItems(page, ROOT);
      await expect.poll(() => upOf(page).isDisabled(), WAIT).toBe(true);
      expect(failuresOf(session)).toEqual([]);
      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-26 F-004/AC-29 [9] ${engine}: キーボードだけで、一覧へフォーカスを移し、docs・sub へ移動して、「上へ」で docs へ戻る`,
    async () => {
      const { page, stack } = session;
      await page.goto(pageUrl(stack, 'proxy'));
      await expectItems(page, ROOT);

      // Tab reaches the list
      expect(await pressUntil(page, 'Tab', () => listHasFocus(page))).toBe(true);

      // The arrow keys select docs, Enter moves into it
      await selectWithArrows(page, 'docs');
      await page.keyboard.press('Enter');

      await expectItems(page, DOCS);
      // The list keeps the focus
      await expect.poll(() => listHasFocus(page), WAIT).toBe(true);

      // The arrow keys select sub, Enter moves into it
      await selectWithArrows(page, 'docs/sub');
      await page.keyboard.press('Enter');

      await expectItems(page, SUB);
      await expect.poll(() => listHasFocus(page), WAIT).toBe(true);

      // Tab or Shift+Tab reaches the button "上へ", Enter moves one level up
      expect(await focusWithTab(page, upOf(page))).toBe(true);
      await page.keyboard.press('Enter');

      await expectItems(page, DOCS);
      await expect.poll(() => crumbOf(page, 'docs').getAttribute('aria-current'), WAIT).toBe('page');
      expect(failuresOf(session)).toEqual([]);
      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-22 F-004/AC-29 [10] ${engine}: 表示中のディレクトリが消えた後の「最新の情報に更新」で「見つかりません」が出て一覧は直前のまま、パンくずの「書類」で誤りの表示が消える`,
    async () => {
      const { page, stack } = session;
      await page.goto(pageUrl(stack, 'proxy'));
      await expectItems(page, ROOT);
      await itemOf(page, 'docs').dblclick();
      await expectItems(page, DOCS);
      expect(await alertText(page)).toBe('');

      fs.rmSync(path.join(stack.sourceDir, 'docs'), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      await refreshOf(page).click();

      await expect.poll(() => alertText(page), WAIT).toContain('見つかりません');
      expect(await shownItems(page)).toEqual(DOCS);

      await crumbOf(page, '書類').click();

      await expectItems(page, ['readme.txt', AMP_NAME]);
      await expect.poll(() => alertText(page), WAIT).toBe('');
      // The 404 of the refresh is the only failure
      expect(failuresOf(session).filter((failure) => !failure.startsWith('404 '))).toEqual([]);
      expectQuietConsole(session, { ignoreFailedResources: true });
    },
    TEST_TIMEOUT,
  );

  it.runIf(engine === 'chromium').each(OPENINGS)(
    `F-004/AC-27 F-004/AC-29 [12] ${engine} × $label: ページの応答のヘッダー content-security-policy は frame-ancestors 'self' を含む`,
    async ({ opening }) => {
      const { page, stack } = session;

      const response = await page.goto(pageUrl(stack, opening));

      expect(response?.status()).toBe(200);
      expect(response?.headers()['content-security-policy'] ?? '').toContain("frame-ancestors 'self'");
      await expectItems(page, ROOT);
      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );
});
