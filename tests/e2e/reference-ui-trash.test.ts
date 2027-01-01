// 参照実装(web/ をまとめた画面)の削除とゴミ箱の画面を、実物のサーバーにつないで、逆プロキシのサブパス(/filetto/)で開き、
// chromium・firefox・webkit のそれぞれで確かめる(F-004 基準 23・24・25・26・29、F-006 基準 8)。
// 領域は role とアクセシブルな名前で、項目は data-path(原本からの相対パス。ゴミ箱では削除前のパス)で引く。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import type { Browser, BrowserContext, BrowserType, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildHost, startStack } from './harness.js';
import type { Stack } from './harness.js';

const WEB_DIR = path.resolve(import.meta.dirname, '../../web');
const SETUP_TIMEOUT = 120_000;
const TEST_TIMEOUT = 60_000;
/** How long a change of the screen is awaited */
const WAIT = { timeout: 20_000 };
/** How long an action waits for its element (shorter than the test, so a missing element is reported as such) */
const ACTION_TIMEOUT = 15_000;
/** How many times a key is pressed at most while looking for an item */
const MAX_PRESSES = 10;
/** How many times Tab, or Shift+Tab, is pressed at most while looking for a focus target */
const MAX_TABS = 40;

const BROWSERS: ReadonlyArray<{ engine: string; type: BrowserType }> = [
  { engine: 'chromium', type: chromium },
  { engine: 'firefox', type: firefox },
  { engine: 'webkit', type: webkit },
];

const FILES: Readonly<Record<string, string>> = {
  'readme.txt': 'hello',
  'docs/a.txt': 'alpha',
  'docs/b.txt': 'bravo',
  'docs/sub/c.txt': 'charlie',
};

const ROOT = ['docs', 'readme.txt'];
const DOCS = ['docs/a.txt', 'docs/b.txt', 'docs/sub'];
const DOCS_WITHOUT_A = ['docs/b.txt', 'docs/sub'];
const DOCS_WITHOUT_SUB = ['docs/a.txt', 'docs/b.txt'];
const ALL_FILES = ['docs/a.txt', 'docs/b.txt', 'docs/sub/c.txt', 'readme.txt'];

/** The path of the deleted file before the deletion, and the texts the screen shows for it */
const DELETED = 'docs/a.txt';
const RESTORE_NAME = `${DELETED} を復元`;
const MOVED_MESSAGE = 'a.txt をごみ箱へ移動しました';
const RESTORED_MESSAGE = `${DELETED} を復元しました`;
const CONFLICT_MESSAGE = `同じ名前のファイルが在るため復元できません: ${DELETED}`;
const FOLDER_MOVED_MESSAGE = 'sub をごみ箱へ移動しました';
const EMPTY_MESSAGE = 'ごみ箱は空です';

/**
 * The servers of this file do not take documents in, so they answer 503 to the preview of a selected file (its text or its content).
 * Only that failure is left out of the checks
 */
const PREVIEW_URL = /\/api\/documents\/[^/]+\/(?:text|content|pdf|thumbnail)(?:\?|$)/;

interface Session {
  readonly stack: Stack;
  readonly context: BrowserContext;
  readonly page: Page;
  /** Console output of the type `error`, and uncaught errors of the page */
  readonly consoleErrors: string[];
  /** Dialogs of the browser (alert・confirm・prompt・beforeunload) that opened */
  readonly dialogs: string[];
}

/** The directory of the built screen (built once) */
let uiDir = '';
/** The directory of the page of the user's app: one empty index.html */
let siteDir = '';

/** The list of the items, in the display of the details */
function itemsOf(page: Page): Locator {
  return page.getByRole('grid', { name: '項目', exact: true });
}

/** The item of the list, by its path from the source directory */
function itemOf(page: Page, itemPath: string): Locator {
  return itemsOf(page).locator(`[data-path=${JSON.stringify(itemPath)}]`);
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

/** The button that opens the trash */
function trashButtonOf(page: Page): Locator {
  return page.getByRole('button', { name: 'ごみ箱', exact: true });
}

function deleteOf(page: Page): Locator {
  return page.getByRole('toolbar', { name: 'コマンド バー', exact: true }).getByRole('button', { name: '削除', exact: true });
}

function trashListOf(page: Page): Locator {
  return page.getByRole('list', { name: 'ごみ箱の項目', exact: true });
}

function trashItemsOf(page: Page): Locator {
  return trashListOf(page).getByRole('listitem');
}

function restoreOf(page: Page): Locator {
  return page.getByRole('button', { name: RESTORE_NAME, exact: true });
}

/** The text of an item of the trash, with every run of white space as one space */
async function itemText(item: Locator): Promise<string> {
  return (await item.innerText()).replace(/\s+/g, ' ').trim();
}

/** Whether the text is on the screen (in an element that is visible) */
async function isShown(page: Page, text: string): Promise<boolean> {
  for (const found of await page.getByText(text).all()) {
    if (await found.isVisible()) return true;
  }
  return false;
}

/** The texts of the elements of the role that are not empty, joined ('' while nothing is reported) */
async function textOf(page: Page, role: 'status' | 'alert'): Promise<string> {
  return (await page.locator(`[role="${role}"]`).allTextContents())
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .join('\n');
}

const statusText = (page: Page): Promise<string> => textOf(page, 'status');
const alertText = (page: Page): Promise<string> => textOf(page, 'alert');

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

/** Whether the keyboard focus fell to the body (or to nothing) */
async function focusIsLost(page: Page): Promise<boolean> {
  return await page.evaluate(() => document.activeElement === null || document.activeElement === document.body);
}

async function isFocused(target: Locator): Promise<boolean> {
  return await target.evaluate((element) => element === document.activeElement);
}

async function selectedItems(page: Page): Promise<string[]> {
  return await itemsOf(page)
    .locator('[data-path][aria-selected="true"]')
    .evaluateAll((items) => items.map((item) => item.getAttribute('data-path') ?? ''));
}

/** Presses the key until the condition holds (at most `max` times). Returns whether it holds */
async function pressUntil(page: Page, key: string, max: number, condition: () => Promise<boolean>): Promise<boolean> {
  if (await condition()) return true;
  for (let pressed = 0; pressed < max; pressed += 1) {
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
  if (await pressUntil(page, 'Shift+Tab', MAX_TABS, () => isFocused(target))) return true;
  // Back to where the search started, then the other way
  for (let pressed = 0; pressed < MAX_TABS; pressed += 1) await page.keyboard.press('Tab');
  return await pressUntil(page, 'Tab', MAX_TABS, () => isFocused(target));
}

/** The files below the directory, as paths relative to it with `/` (an absent directory has none) */
function filesBelow(directory: string, prefix = ''): string[] {
  if (!fs.existsSync(directory)) return [];
  const found: string[] = [];
  for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
    if (dirent.isDirectory()) found.push(...filesBelow(path.join(directory, dirent.name), relative));
    else found.push(relative);
  }
  return found.sort();
}

function sourcePath(stack: Stack, relative: string): string {
  return path.join(stack.sourceDir, ...relative.split('/'));
}

/** The content of the file of the source directory; null while the file is absent */
function sourceContent(stack: Stack, relative: string): string | null {
  const file = sourcePath(stack, relative);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

/** The contents of the files below the directory of the trash */
function trashContents(stack: Stack): string[] {
  return filesBelow(stack.trashDir).map((relative) => fs.readFileSync(path.join(stack.trashDir, ...relative.split('/')), 'utf8'));
}

/** No console output of the type `error`, no uncaught error of the page, and no dialog of the browser */
function expectQuiet(session: Session, options: { ignoreFailedResources?: boolean } = {}): void {
  const errors = options.ignoreFailedResources === true ? session.consoleErrors.filter((text) => !/Failed to load resource/i.test(text)) : session.consoleErrors;
  expect(errors).toEqual([]);
  expect(session.dialogs).toEqual([]);
}

async function openSession(browser: Browser, env: Readonly<Record<string, string>>): Promise<Session> {
  const stack = await startStack({ siteDir, files: FILES, env: { FILETTO_UI_PATH: uiDir, ...env } });
  const context = await browser.newContext();
  context.setDefaultTimeout(ACTION_TIMEOUT);
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  const dialogs: string[] = [];
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const isPreview = /Failed to load resource.*503/i.test(message.text()) && PREVIEW_URL.test(message.location().url);
    if (!isPreview) consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => {
    consoleErrors.push(`uncaught: ${error.message}`);
  });
  page.on('dialog', (dialog) => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss().catch(() => undefined);
  });
  return { stack, context, page, consoleErrors, dialogs };
}

/** Opens the screen through the reverse proxy, and waits for the list of the root (the screen that is opened first) */
async function openScreen(session: Session): Promise<void> {
  await session.page.goto(`${session.stack.origin}/filetto/`);
  await expectItems(session.page, ROOT);
}

/** With the mouse: opens the screen, moves into docs, selects a.txt and presses the button `削除` */
async function deleteDocsA(session: Session): Promise<void> {
  const { page, stack } = session;
  await openScreen(session);
  await itemOf(page, 'docs').dblclick();
  await expectItems(page, DOCS);
  await itemOf(page, DELETED).click();
  await expect.poll(() => deleteOf(page).isDisabled(), WAIT).toBe(false);
  await deleteOf(page).click();
  await expectItems(page, DOCS_WITHOUT_A);
  await expect.poll(() => statusText(page), WAIT).toBe(MOVED_MESSAGE);
  await expect.poll(() => sourceContent(stack, DELETED), WAIT).toBeNull();
}

/** Waits until the trash is the shown screen: the list of the items is gone, and the trash or its emptiness is shown */
async function expectTrashShown(page: Page): Promise<void> {
  await expect.poll(async () => (await trashListOf(page).isVisible()) || (await isShown(page, EMPTY_MESSAGE)), WAIT).toBe(true);
  await expect.poll(() => itemsOf(page).isVisible(), WAIT).toBe(false);
}

/** Presses the button `ごみ箱` and waits until the screen of the trash is the shown one */
async function openTrash(page: Page): Promise<void> {
  await trashButtonOf(page).click();
  await expectTrashShown(page);
}

/** Today in the time zone of the browser and of this process, as [year, month, day] */
function today(): number[] {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()];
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

describe('[9] 試験の組', () => {
  it('F-004/AC-29 [9] 参照実装の画面を 1 回まとめ、3 つのブラウザ(chromium・firefox・webkit)で回す', () => {
    expect(BROWSERS.map(({ engine }) => engine)).toEqual(['chromium', 'firefox', 'webkit']);
    expect(new Set(BROWSERS.map(({ type }) => type.name())).size).toBe(3);
    expect(fs.existsSync(path.join(uiDir, 'index.html'))).toBe(true);
  });
});

describe.each(BROWSERS)('参照実装の削除とゴミ箱 × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

  /** Every test starts from a fresh source directory, a fresh server and a fresh page */
  async function open(env: Readonly<Record<string, string>> = {}): Promise<Session> {
    session = await openSession(browser, env);
    return session;
  }

  beforeAll(async () => {
    browser = await type.launch();
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await browser?.close();
  });

  afterEach(async () => {
    const opened = session;
    session = undefined;
    await opened?.context.close();
    await opened?.stack.close();
  }, SETUP_TIMEOUT);

  it(
    `F-004/AC-24 F-004/AC-29 [1] ${engine}: 「削除」は項目(ファイルとフォルダー)が選ばれている間だけ有効で、押すと項目が一覧から消え、実体が原本ディレクトリからゴミ箱のディレクトリへ移る`,
    async () => {
      const opened = await open();
      const { page, stack } = opened;
      await openScreen(opened);

      // The screen starts on the files, with nothing reported and no item selected
      expect(await itemsOf(page).isVisible()).toBe(true);
      expect(await trashListOf(page).isVisible()).toBe(false);
      expect(await statusText(page)).toBe('');
      expect(await selectedItems(page)).toEqual([]);
      expect(await deleteOf(page).isDisabled()).toBe(true);

      await itemOf(page, 'docs').dblclick();
      await expectItems(page, DOCS);

      // A folder is selected: enabled (F-006 AC-8)
      await itemOf(page, 'docs/sub').click();
      await expect.poll(() => selectedItems(page), WAIT).toEqual(['docs/sub']);
      await expect.poll(() => deleteOf(page).isDisabled(), WAIT).toBe(false);

      // The selection is taken back with Ctrl: disabled
      await itemOf(page, 'docs/sub').click({ modifiers: ['ControlOrMeta'] });
      await expect.poll(() => selectedItems(page), WAIT).toEqual([]);
      await expect.poll(() => deleteOf(page).isDisabled(), WAIT).toBe(true);

      // A file is selected: enabled
      await itemOf(page, DELETED).click();
      await expect.poll(() => selectedItems(page), WAIT).toEqual([DELETED]);
      await expect.poll(() => deleteOf(page).isDisabled(), WAIT).toBe(false);

      await deleteOf(page).click();

      await expectItems(page, DOCS_WITHOUT_A);
      await expect.poll(() => statusText(page), WAIT).toBe(MOVED_MESSAGE);
      await expect.poll(() => sourceContent(stack, DELETED), WAIT).toBeNull();
      expect(filesBelow(stack.sourceDir)).toEqual(ALL_FILES.filter((file) => file !== DELETED));
      // Moved, not copied: the one file of the trash holds the content
      await expect.poll(() => trashContents(stack), WAIT).toEqual(['alpha']);
      await expect.poll(() => focusIsLost(page), WAIT).toBe(false);
      expect(await alertText(page)).toBe('');
      expectQuiet(opened);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-23 F-004/AC-24 F-004/AC-29 [2] ${engine}: 削除の後に「ごみ箱」を押すと、項目の一覧が見えなくなり、ごみ箱の項目に docs/a.txt・残り 30 日・復元のボタンを持つ項目が 1 つ在る`,
    async () => {
      const opened = await open();
      const { page } = opened;
      await deleteDocsA(opened);
      expect(await itemsOf(page).isVisible()).toBe(true);
      expect(await trashListOf(page).isVisible()).toBe(false);

      await trashButtonOf(page).click();

      await expect.poll(() => itemsOf(page).isVisible(), WAIT).toBe(false);
      await expect.poll(() => trashItemsOf(page).count(), WAIT).toBe(1);
      expect(await trashListOf(page).isVisible()).toBe(true);
      expect(await trashItemsOf(page).getAttribute('data-path')).toBe(DELETED);
      const text = await itemText(trashItemsOf(page));
      expect(text).toContain(DELETED);
      expect(text).toContain('残り 30 日');
      expect(await trashItemsOf(page).getByRole('button', { name: RESTORE_NAME, exact: true }).count()).toBe(1);
      expect(await isShown(page, EMPTY_MESSAGE)).toBe(false);
      expectQuiet(opened);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-23 F-004/AC-29 [2] ${engine}: 何も削除していないときにごみ箱を開くと、「ごみ箱は空です」が見え、項目(listitem)は 0 個`,
    async () => {
      const opened = await open();
      const { page } = opened;
      await openScreen(opened);

      await openTrash(page);

      await expect.poll(() => isShown(page, EMPTY_MESSAGE), WAIT).toBe(true);
      expect(await trashItemsOf(page).count()).toBe(0);
      // No other list on the screen has an item either (the breadcrumbs of the address bar are list items too)
      const crumbs = await page.getByRole('navigation', { name: 'アドレス バー', exact: true }).getByRole('listitem').count();
      expect(await page.getByRole('listitem').count()).toBe(crumbs);
      expect(await itemsOf(page).isVisible()).toBe(false);
      expectQuiet(opened);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-23 F-004/AC-29 [3] ${engine}: 保持期間が無期限(FILETTO_TRASH_RETENTION_DAYS=unlimited)のとき、項目は「無期限」を表示し、「残り」を表示しない`,
    async () => {
      const opened = await open({ FILETTO_TRASH_RETENTION_DAYS: 'unlimited' });
      const { page } = opened;
      await deleteDocsA(opened);

      await openTrash(page);

      await expect.poll(() => trashItemsOf(page).count(), WAIT).toBe(1);
      const text = await itemText(trashItemsOf(page));
      expect(text).toContain(DELETED);
      expect(text).toContain('無期限');
      expect(text).not.toContain('残り');
      expectQuiet(opened);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-23 F-004/AC-29 [4] ${engine}: 残日数が 1 日の項目が在っても、残日数の表示(残り 1 日)のほかに、完全削除の予告を画面のどこにも出さない`,
    async () => {
      const opened = await open({ FILETTO_TRASH_RETENTION_DAYS: '1' });
      const { page } = opened;
      const days = [today()];
      await deleteDocsA(opened);
      days.push(today());
      // Opened anew: the report of the deletion (role="status") belongs to the screen before, and a fresh screen starts empty
      await page.reload();
      // The place is kept over the reload (F-007 criterion 26)
      await expectItems(page, ['docs/b.txt', 'docs/sub']);
      await expect.poll(() => statusText(page), WAIT).toBe('');

      await openTrash(page);

      await expect.poll(() => trashItemsOf(page).count(), WAIT).toBe(1);
      const item = trashItemsOf(page);
      expect(await itemText(item)).toContain('残り 1 日');
      expect(await item.getByRole('button', { name: RESTORE_NAME, exact: true }).count()).toBe(1);

      // Nothing but the name, the path, the place, the date of the deletion, the size, the remaining days and the name of the button in the item.
      // Each of the date, the time and the size is taken out once: a second date (the one of the complete deletion) would be left
      const text = await itemText(item);
      const dates = [...text.matchAll(/(\d{4})\D{1,2}(\d{1,2})\D{1,2}(\d{1,2})/g)].map((match) => match.slice(1, 4).map(Number));
      expect(dates).toHaveLength(1);
      expect(days).toContainEqual(dates[0]);
      const residue = ['元の場所', '削除した日時', 'サイズ']
        .reduce((rest, label) => rest.replace(label, ''), text)
        .replaceAll(RESTORE_NAME, '')
        .replaceAll('残り 1 日', '')
        .replaceAll(DELETED, '')
        .replace(/\d{4}\D{1,2}\d{1,2}\D{1,2}\d{1,2}日?/, '')
        .replace(/(?:午前|午後)?\s*\d{1,2}:\d{2}(?::\d{2})?/, '')
        .replace(/\d+(?:\.\d+)?\s*(?:バイト|KB|B)/, '')
        .replace('a.txt', '')
        .replace('書類', '')
        .replace('docs', '')
        .replace(/[\s:/\\>›・,、()()]/g, '');
      expect(residue).toBe('');

      // No toast, no popup, no badge of the title
      expect(await alertText(page)).toBe('');
      expect(await statusText(page)).toBe('');
      expect(await page.title()).toBe('Filetto');
      expect(await page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').count()).toBe(0);
      expectQuiet(opened);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-24 F-004/AC-29 [5] ${engine}: 「docs/a.txt を復元」を押すと、項目が消えて「ごみ箱は空です」になり、ファイルが削除前のパスへ戻り、木から docs へ戻ると一覧に a.txt が在る`,
    async () => {
      const opened = await open();
      const { page, stack } = opened;
      await deleteDocsA(opened);
      await openTrash(page);
      await expect.poll(() => trashItemsOf(page).count(), WAIT).toBe(1);

      await restoreOf(page).click();

      await expect.poll(() => trashItemsOf(page).count(), WAIT).toBe(0);
      await expect.poll(() => isShown(page, EMPTY_MESSAGE), WAIT).toBe(true);
      await expect.poll(() => statusText(page), WAIT).toBe(RESTORED_MESSAGE);
      await expect.poll(() => sourceContent(stack, DELETED), WAIT).toBe('alpha');
      await expect.poll(() => filesBelow(stack.trashDir), WAIT).toEqual([]);
      expect(filesBelow(stack.sourceDir)).toEqual(ALL_FILES);
      await expect.poll(() => focusIsLost(page), WAIT).toBe(false);
      expect(await alertText(page)).toBe('');

      // Back to the files by the tree: the root is always in it
      await page.getByRole('tree', { name: 'フォルダー', exact: true }).getByText('書類', { exact: true }).click();

      await expect.poll(() => itemsOf(page).isVisible(), WAIT).toBe(true);
      expect(await trashListOf(page).isVisible()).toBe(false);
      await expectItems(page, ROOT);
      // The list is fetched again for docs
      await itemOf(page, 'docs').dblclick();
      await expectItems(page, DOCS);
      expectQuiet(opened);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-25 F-004/AC-29 [6] ${engine}: 復元先に同名のファイルが在ると、衝突と復元先のパスを表示して項目を残し、同名のファイルを除いた後の復元は成功する`,
    async () => {
      const opened = await open();
      const { page, stack } = opened;
      await deleteDocsA(opened);
      fs.writeFileSync(sourcePath(stack, DELETED), 'other');
      await openTrash(page);
      await expect.poll(() => trashItemsOf(page).count(), WAIT).toBe(1);
      expect(await alertText(page)).toBe('');

      await restoreOf(page).click();

      await expect.poll(() => alertText(page), WAIT).toBe(CONFLICT_MESSAGE);
      expect(await trashItemsOf(page).count()).toBe(1);
      expect(await itemText(trashItemsOf(page))).toContain(DELETED);
      expect(await restoreOf(page).count()).toBe(1);
      expect(await isShown(page, EMPTY_MESSAGE)).toBe(false);
      expect(sourceContent(stack, DELETED)).toBe('other');
      expect(trashContents(stack)).toEqual(['alpha']);

      fs.rmSync(sourcePath(stack, DELETED), { force: true, maxRetries: 10, retryDelay: 100 });
      await restoreOf(page).click();

      await expect.poll(() => sourceContent(stack, DELETED), WAIT).toBe('alpha');
      await expect.poll(() => alertText(page), WAIT).toBe('');
      await expect.poll(() => trashItemsOf(page).count(), WAIT).toBe(0);
      await expect.poll(() => statusText(page), WAIT).toBe(RESTORED_MESSAGE);
      await expect.poll(() => filesBelow(stack.trashDir), WAIT).toEqual([]);
      // The 409 of the conflict is the only failure the console may report
      expectQuiet(opened, { ignoreFailedResources: true });
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-26 F-004/AC-29 [7] ${engine}: キーボードだけで、docs へ移動して a.txt を Delete で削除し、「ごみ箱」を開いて復元でき、フォーカスが body に落ちない`,
    async () => {
      const opened = await open();
      const { page, stack } = opened;
      await openScreen(opened);

      // Tab reaches the list; the arrow keys and Enter move into docs
      expect(await pressUntil(page, 'Tab', MAX_TABS, () => listHasFocus(page))).toBe(true);
      await selectWithArrows(page, 'docs');
      await page.keyboard.press('Enter');
      await expectItems(page, DOCS);

      await selectWithArrows(page, DELETED);
      await page.keyboard.press('Delete');

      await expectItems(page, DOCS_WITHOUT_A);
      await expect.poll(() => sourceContent(stack, DELETED), WAIT).toBeNull();
      await expect.poll(() => statusText(page), WAIT).toBe(MOVED_MESSAGE);
      await expect.poll(() => trashContents(stack), WAIT).toEqual(['alpha']);
      await expect.poll(() => focusIsLost(page), WAIT).toBe(false);

      // Tab or Shift+Tab reaches the button `ごみ箱`, Enter opens the screen of the trash
      expect(await focusWithTab(page, trashButtonOf(page))).toBe(true);
      await page.keyboard.press('Enter');

      await expectTrashShown(page);
      await expect.poll(() => restoreOf(page).count(), WAIT).toBe(1);

      // Tab reaches the button of the restoration, Enter restores
      expect(await pressUntil(page, 'Tab', MAX_TABS, () => isFocused(restoreOf(page)))).toBe(true);
      await page.keyboard.press('Enter');

      await expect.poll(() => sourceContent(stack, DELETED), WAIT).toBe('alpha');
      await expect.poll(() => trashItemsOf(page).count(), WAIT).toBe(0);
      await expect.poll(() => statusText(page), WAIT).toBe(RESTORED_MESSAGE);
      await expect.poll(() => focusIsLost(page), WAIT).toBe(false);
      expect(filesBelow(stack.sourceDir)).toEqual(ALL_FILES);
      expectQuiet(opened);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-004/AC-26 F-004/AC-29 F-006/AC-8 F-006/AC-26 [8] ${engine}: Delete キーは、項目が選ばれていないときは何も消さず、フォルダーが選ばれているときは、中の項目ごとゴミ箱へ移す`,
    async () => {
      const opened = await open();
      const { page, stack } = opened;
      await openScreen(opened);
      expect(await pressUntil(page, 'Tab', MAX_TABS, () => listHasFocus(page))).toBe(true);

      // No item is selected yet (the first item is a folder in any case)
      expect(await selectedItems(page)).toEqual([]);
      await page.keyboard.press('Delete');

      // The move below passes through the server after the key: what the key would have done is done by then
      await selectWithArrows(page, 'docs');
      await page.keyboard.press('Enter');
      await expectItems(page, DOCS);
      expect(filesBelow(stack.sourceDir)).toEqual(ALL_FILES);
      expect(filesBelow(stack.trashDir)).toEqual([]);
      expect(await statusText(page)).toBe('');
      expect(await alertText(page)).toBe('');

      // The folder sub is selected: it goes to the trash with what is in it, and nothing else does
      await selectWithArrows(page, 'docs/sub');
      await page.keyboard.press('Delete');

      await expectItems(page, DOCS_WITHOUT_SUB);
      await expect.poll(() => fs.existsSync(sourcePath(stack, 'docs/sub')), WAIT).toBe(false);
      expect(filesBelow(stack.sourceDir)).toEqual(ALL_FILES.filter((file) => file !== 'docs/sub/c.txt'));
      await expect.poll(() => trashContents(stack), WAIT).toEqual(['charlie']);
      await expect.poll(() => statusText(page), WAIT).toBe(FOLDER_MOVED_MESSAGE);
      expect(await alertText(page)).toBe('');
      await expect.poll(() => focusIsLost(page), WAIT).toBe(false);
      expectQuiet(opened);
    },
    TEST_TIMEOUT,
  );
});
