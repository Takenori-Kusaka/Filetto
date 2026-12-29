// 参照実装(web/ をまとめた画面。Filetto のサーバーがベースパスの直下で配る)を、実物のサーバーにつないで、
// 直結と、逆プロキシのサブパス(/filetto/)の 2 つの開き方で、chromium・firefox・webkit のそれぞれで確かめる
// (F-004 基準 22・26・27・29)。要素は role とアクセシブルな名前で引く。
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
/** How many times a key is pressed at most while looking for a focus target or a row */
const MAX_PRESSES = 10;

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
const DOCS = ['a.txt', 'b.txt', 'sub'];
const SUB = ['c.txt'];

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

/** The search is the screen that is opened first: moves to the files */
async function openFiles(page: Page): Promise<void> {
  await page.getByRole('navigation', { name: '画面', exact: true }).getByRole('button', { name: 'ファイル', exact: true }).click();
}

function listOf(page: Page): Locator {
  return page.getByRole('listbox', { name: 'ファイルの一覧', exact: true });
}

/** The row of the entry: the accessible name of a row starts with the name of the entry */
function rowOf(page: Page, name: string): Locator {
  return listOf(page).getByRole('option', { name: new RegExp(`^${escapeRegExp(name)}`) });
}

/** How many rows the list has, and how many rows start with each of the names */
async function rowCounts(page: Page, names: readonly string[]): Promise<{ rows: number; byName: Record<string, number> }> {
  const byName: Record<string, number> = {};
  for (const name of names) byName[name] = await rowOf(page, name).count();
  return { rows: await listOf(page).getByRole('option').count(), byName };
}

/** Waits until the list has exactly one row for each of the names, and no other row */
async function expectRows(page: Page, names: readonly string[]): Promise<void> {
  await expect
    .poll(() => rowCounts(page, names), WAIT)
    .toEqual({ rows: names.length, byName: Object.fromEntries(names.map((name) => [name, 1])) });
}

function crumbsOf(page: Page): Locator {
  return page.getByRole('navigation', { name: 'パンくず', exact: true });
}

function crumbOf(page: Page, name: string): Locator {
  return crumbsOf(page).getByRole('button', { name, exact: true });
}

function upOf(page: Page): Locator {
  return page.getByRole('button', { name: '上へ', exact: true });
}

function refreshOf(page: Page): Locator {
  return page.getByRole('button', { name: '更新', exact: true });
}

/** The text of the element of role="alert" (looked up by the attribute: the element stays while it is empty) */
async function alertText(page: Page): Promise<string> {
  return ((await page.locator('[role="alert"]').textContent()) ?? '').trim();
}

async function activeRole(page: Page): Promise<string | null> {
  return await page.evaluate(() => document.activeElement?.getAttribute('role') ?? null);
}

async function isFocused(target: Locator): Promise<boolean> {
  return await target.evaluate((element) => element === document.activeElement);
}

async function isSelected(page: Page, name: string): Promise<boolean> {
  return (await rowOf(page, name).getAttribute('aria-selected')) === 'true';
}

/** Presses the key until the condition holds (at most MAX_PRESSES times). Returns whether it holds */
async function pressUntil(page: Page, key: string, condition: () => Promise<boolean>): Promise<boolean> {
  if (await condition()) return true;
  for (let pressed = 0; pressed < MAX_PRESSES; pressed += 1) {
    await page.keyboard.press(key);
    if (await condition()) return true;
  }
  return false;
}

/** Presses ArrowDown until the row of the entry is the selected one (keyboard only) */
async function selectWithArrowDown(page: Page, name: string): Promise<void> {
  const list = listOf(page);
  for (let pressed = 0; pressed < MAX_PRESSES && !(await isSelected(page, name)); pressed += 1) {
    const before = await list.getAttribute('aria-activedescendant');
    await page.keyboard.press('ArrowDown');
    // The selection moves with the key; at the last row it stays where it is
    try {
      await expect.poll(() => list.getAttribute('aria-activedescendant'), { timeout: 2_000 }).not.toBe(before);
    } catch {
      // not moved: the loop ends by the count, and the check below reports it
    }
  }
  await expect.poll(() => isSelected(page, name), WAIT).toBe(true);
  const id = await rowOf(page, name).getAttribute('id');
  expect(id ?? '').not.toBe('');
  expect(await list.getAttribute('aria-activedescendant')).toBe(id);
}

/** Tab, or Shift+Tab, until the target has the focus (at most MAX_PRESSES times each; keyboard only) */
async function focusWithTab(page: Page, target: Locator): Promise<boolean> {
  if (await pressUntil(page, 'Shift+Tab', () => isFocused(target))) return true;
  // Back to where the search started, then the other way
  for (let pressed = 0; pressed < MAX_PRESSES; pressed += 1) await page.keyboard.press('Tab');
  return await pressUntil(page, 'Tab', () => isFocused(target));
}

/** Requests that failed: a status of 400 or more, or no response at all */
function failuresOf(session: Session): string[] {
  return [
    ...session.responses.filter((seen) => seen.status >= 400).map((seen) => `${seen.status} ${seen.url}`),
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
    if (message.type() === 'error') consoleErrors.push(message.text());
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
    `F-004/AC-22 F-004/AC-29 [7] ${engine} × $label: 開くと一覧に docs・readme.txt・a&amp;b.txt の行が描かれ、ページの要求に失敗が無い`,
    async ({ opening }) => {
      const { page, stack } = session;

      await page.goto(pageUrl(stack, opening));
      await openFiles(page);

      await expectRows(page, ROOT);
      expect(await page.title()).toBe('Filetto');
      expect(await page.locator('html').getAttribute('lang')).toBe('ja');
      expect(await rowOf(page, 'docs').getAttribute('data-kind')).toBe('directory');
      expect(await rowOf(page, 'readme.txt').getAttribute('data-kind')).toBe('file');
      // The name is shown as the 5 characters `&amp;`, not as `&`
      expect(await rowOf(page, 'a&b.txt').count()).toBe(0);
      expect(await rowOf(page, AMP_NAME).innerText()).toContain(AMP_NAME);
      expect(await listOf(page).innerText()).not.toContain('a&b.txt');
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
    `F-004/AC-22 F-004/AC-29 [8] ${engine}: docs のダブルクリックで一覧とパンくずが替わり、パンくずの「ルート」と「上へ」でルートへ戻る`,
    async () => {
      const { page, stack } = session;
      await page.goto(pageUrl(stack, 'proxy'));
      await openFiles(page);
      await expectRows(page, ROOT);
      expect(await crumbOf(page, 'ルート').count()).toBe(1);
      expect(await crumbOf(page, 'docs').count()).toBe(0);
      expect(await upOf(page).isDisabled()).toBe(true);

      await rowOf(page, 'docs').dblclick();

      await expectRows(page, DOCS);
      await expect.poll(() => crumbOf(page, 'docs').count(), WAIT).toBe(1);
      await expect.poll(() => crumbOf(page, 'docs').getAttribute('aria-current'), WAIT).toBe('page');
      await expect.poll(() => upOf(page).isDisabled(), WAIT).toBe(false);

      await crumbOf(page, 'ルート').click();

      await expectRows(page, ROOT);
      await expect.poll(() => crumbOf(page, 'docs').count(), WAIT).toBe(0);
      await expect.poll(() => upOf(page).isDisabled(), WAIT).toBe(true);

      await rowOf(page, 'docs').dblclick();
      await expectRows(page, DOCS);
      await expect.poll(() => upOf(page).isDisabled(), WAIT).toBe(false);

      await upOf(page).click();

      await expectRows(page, ROOT);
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
      await openFiles(page);
      await expectRows(page, ROOT);

      // Tab reaches the list
      expect(await pressUntil(page, 'Tab', async () => (await activeRole(page)) === 'listbox')).toBe(true);
      const list = await listOf(page).elementHandle();
      if (list === null) throw new Error('一覧(listbox)の要素が在りません');
      expect(await list.evaluate((element) => element === document.activeElement)).toBe(true);

      // ArrowDown selects docs, Enter moves into it
      await selectWithArrowDown(page, 'docs');
      await page.keyboard.press('Enter');

      await expectRows(page, DOCS);
      // The list is the same element, and it keeps the focus
      expect(await list.evaluate((element) => element.isConnected && element === document.activeElement)).toBe(true);
      expect(await activeRole(page)).toBe('listbox');

      // ArrowDown selects sub, Enter moves into it
      await selectWithArrowDown(page, 'sub');
      await page.keyboard.press('Enter');

      await expectRows(page, SUB);
      expect(await list.evaluate((element) => element.isConnected && element === document.activeElement)).toBe(true);
      expect(await activeRole(page)).toBe('listbox');

      // Tab or Shift+Tab reaches the button "上へ", Enter moves one level up
      expect(await focusWithTab(page, upOf(page))).toBe(true);
      await page.keyboard.press('Enter');

      await expectRows(page, DOCS);
      await expect.poll(() => crumbOf(page, 'docs').getAttribute('aria-current'), WAIT).toBe('page');
      expect(failuresOf(session)).toEqual([]);
      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-22 F-004/AC-29 [10] ${engine}: 表示中のディレクトリが消えた後の「更新」で「見つかりません」が出て一覧は直前のまま、パンくずの「ルート」で誤りの表示が消える`,
    async () => {
      const { page, stack } = session;
      await page.goto(pageUrl(stack, 'proxy'));
      await openFiles(page);
      await expectRows(page, ROOT);
      await rowOf(page, 'docs').dblclick();
      await expectRows(page, DOCS);
      expect(await alertText(page)).toBe('');

      fs.rmSync(path.join(stack.sourceDir, 'docs'), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      await refreshOf(page).click();

      await expect.poll(() => alertText(page), WAIT).toContain('見つかりません');
      expect(await rowCounts(page, DOCS)).toEqual({ rows: 3, byName: { 'a.txt': 1, 'b.txt': 1, sub: 1 } });

      await crumbOf(page, 'ルート').click();

      await expectRows(page, ['readme.txt', AMP_NAME]);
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
      await openFiles(page);

      expect(response?.status()).toBe(200);
      expect(response?.headers()['content-security-policy'] ?? '').toContain("frame-ancestors 'self'");
      await expectRows(page, ROOT);
      expectQuietConsole(session);
    },
    TEST_TIMEOUT,
  );
});
