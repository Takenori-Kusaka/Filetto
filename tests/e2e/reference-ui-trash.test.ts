// 参照実装(web/ をまとめた画面)の削除とゴミ箱の画面を、実物のサーバーにつないで、逆プロキシのサブパス(/filetto/)で開き、
// chromium・firefox・webkit のそれぞれで確かめる(F-004 基準 23・24・25・26・29)。要素は role とアクセシブルな名前で引く。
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
/** How many times a key is pressed at most while looking for a row */
const MAX_PRESSES = 10;
/** How many times Tab, or Shift+Tab, is pressed at most while looking for a focus target */
const MAX_TABS = 15;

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
const DOCS = ['a.txt', 'b.txt', 'sub'];
const DOCS_WITHOUT_A = ['b.txt', 'sub'];
const SUB = ['c.txt'];
const ALL_FILES = ['docs/a.txt', 'docs/b.txt', 'docs/sub/c.txt', 'readme.txt'];

/** The path of the deleted file before the deletion, and the texts the screen shows for it */
const DELETED = 'docs/a.txt';
const RESTORE_NAME = `${DELETED} を復元`;
const MOVED_MESSAGE = 'a.txt をゴミ箱へ移動しました';
const RESTORED_MESSAGE = `${DELETED} を復元しました`;
const CONFLICT_MESSAGE = `同じ名前のファイルが在るため復元できません: ${DELETED}`;
const EMPTY_MESSAGE = 'ゴミ箱は空です';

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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function listOf(page: Page): Locator {
  return page.getByRole('listbox', { name: 'ファイルの一覧', exact: true });
}

/** The row of the entry: the accessible name of a row starts with the name of the entry */
function rowOf(page: Page, name: string): Locator {
  return listOf(page).getByRole('option', { name: new RegExp(`^${escapeRegExp(name)}`) });
}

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

/** The button of the switch of the screens (role="navigation", name `画面`) */
function screenButtonOf(page: Page, name: 'ファイル' | 'ゴミ箱'): Locator {
  return page.getByRole('navigation', { name: '画面', exact: true }).getByRole('button', { name, exact: true });
}

function deleteOf(page: Page): Locator {
  return page.getByRole('button', { name: '削除', exact: true });
}

function trashListOf(page: Page): Locator {
  return page.getByRole('list', { name: 'ゴミ箱の一覧', exact: true });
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

/** The text of the one element of role="status" (looked up by the attribute: the element stays while it is empty) */
async function statusText(page: Page): Promise<string> {
  const texts = await page.locator('[role="status"]').allTextContents();
  if (texts.length !== 1) throw new Error(`role="status" の要素が ${texts.length} 個在ります(1 個のはず)`);
  return (texts[0] ?? '').trim();
}

/** The texts of the elements of role="alert" that are not empty, joined ('' while nothing is reported) */
async function alertText(page: Page): Promise<string> {
  const texts = await page.locator('[role="alert"]').allTextContents();
  if (texts.length === 0) throw new Error('role="alert" の要素が在りません');
  return texts
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .join('\n');
}

async function activeRole(page: Page): Promise<string | null> {
  return await page.evaluate(() => document.activeElement?.getAttribute('role') ?? null);
}

/** Whether the keyboard focus fell to the body (or to nothing) */
async function focusIsLost(page: Page): Promise<boolean> {
  return await page.evaluate(() => document.activeElement === null || document.activeElement === document.body);
}

async function isFocused(target: Locator): Promise<boolean> {
  return await target.evaluate((element) => element === document.activeElement);
}

async function isSelected(page: Page, name: string): Promise<boolean> {
  return (await rowOf(page, name).getAttribute('aria-selected')) === 'true';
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
    if (message.type() === 'error') consoleErrors.push(message.text());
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

/** Opens the screen through the reverse proxy, moves to the files (the search is opened first), and waits for the list of the root */
async function openScreen(session: Session): Promise<void> {
  await session.page.goto(`${session.stack.origin}/filetto/`);
  await screenButtonOf(session.page, 'ファイル').click();
  await expectRows(session.page, ROOT);
}

/** With the mouse: opens the screen, moves into docs, selects a.txt and presses the button `削除` */
async function deleteDocsA(session: Session): Promise<void> {
  const { page, stack } = session;
  await openScreen(session);
  await rowOf(page, 'docs').dblclick();
  await expectRows(page, DOCS);
  await rowOf(page, 'a.txt').click();
  await expect.poll(() => deleteOf(page).isDisabled(), WAIT).toBe(false);
  await deleteOf(page).click();
  await expectRows(page, DOCS_WITHOUT_A);
  await expect.poll(() => statusText(page), WAIT).toBe(MOVED_MESSAGE);
  await expect.poll(() => sourceContent(stack, DELETED), WAIT).toBeNull();
}

/** Presses the button `ゴミ箱` and waits until the screen of the trash is the shown one */
async function openTrash(page: Page): Promise<void> {
  await screenButtonOf(page, 'ゴミ箱').click();
  await expect.poll(() => screenButtonOf(page, 'ゴミ箱').getAttribute('aria-current'), WAIT).toBe('page');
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
    `F-004/AC-24 F-004/AC-29 [1] ${engine}: 「削除」はファイルの行が選ばれている間だけ有効で、押すと行が一覧から消え、実体が原本ディレクトリからゴミ箱のディレクトリへ移る`,
    async () => {
      const opened = await open();
      const { page, stack } = opened;
      await openScreen(opened);

      // The screen starts on the files, with nothing reported and no row selected
      expect(await screenButtonOf(page, 'ファイル').getAttribute('aria-current')).toBe('page');
      expect(await screenButtonOf(page, 'ゴミ箱').getAttribute('aria-current')).not.toBe('page');
      expect(await statusText(page)).toBe('');
      expect(await deleteOf(page).isDisabled()).toBe(true);

      await rowOf(page, 'docs').dblclick();
      await expectRows(page, DOCS);

      // A directory is selected: disabled
      await rowOf(page, 'sub').click();
      await expect.poll(() => isSelected(page, 'sub'), WAIT).toBe(true);
      expect(await rowOf(page, 'sub').getAttribute('data-kind')).toBe('directory');
      expect(await deleteOf(page).isDisabled()).toBe(true);

      // A file is selected: enabled
      await rowOf(page, 'a.txt').click();
      await expect.poll(() => isSelected(page, 'a.txt'), WAIT).toBe(true);
      await expect.poll(() => deleteOf(page).isDisabled(), WAIT).toBe(false);

      await deleteOf(page).click();

      await expectRows(page, DOCS_WITHOUT_A);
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
    `F-004/AC-23 F-004/AC-24 F-004/AC-29 [2] ${engine}: 削除の後に「ゴミ箱」を押すと、一覧(listbox)が見えなくなり、ゴミ箱の一覧に docs/a.txt・残り 30 日・復元のボタンを持つ項目が 1 つ在る`,
    async () => {
      const opened = await open();
      const { page } = opened;
      await deleteDocsA(opened);
      expect(await listOf(page).isVisible()).toBe(true);

      await screenButtonOf(page, 'ゴミ箱').click();

      await expect.poll(() => screenButtonOf(page, 'ゴミ箱').getAttribute('aria-current'), WAIT).toBe('page');
      await expect.poll(() => screenButtonOf(page, 'ファイル').getAttribute('aria-current'), WAIT).not.toBe('page');
      await expect.poll(() => listOf(page).isVisible(), WAIT).toBe(false);
      await expect.poll(() => trashItemsOf(page).count(), WAIT).toBe(1);
      expect(await trashListOf(page).isVisible()).toBe(true);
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
    `F-004/AC-23 F-004/AC-29 [2] ${engine}: 何も削除していないときにゴミ箱を開くと、「ゴミ箱は空です」が見え、項目(listitem)は 0 個`,
    async () => {
      const opened = await open();
      const { page } = opened;
      await openScreen(opened);

      await openTrash(page);

      await expect.poll(() => isShown(page, EMPTY_MESSAGE), WAIT).toBe(true);
      expect(await trashItemsOf(page).count()).toBe(0);
      expect(await page.getByRole('listitem').count()).toBe(0);
      expect(await listOf(page).isVisible()).toBe(false);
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
      await deleteDocsA(opened);
      // Opened anew: the report of the deletion (role="status") belongs to the screen before, and a fresh screen starts empty
      await page.reload();
      await screenButtonOf(page, 'ファイル').click();
      await expect.poll(() => screenButtonOf(page, 'ファイル').getAttribute('aria-current'), WAIT).toBe('page');
      await expect.poll(() => statusText(page), WAIT).toBe('');

      await openTrash(page);

      await expect.poll(() => trashItemsOf(page).count(), WAIT).toBe(1);
      const item = trashItemsOf(page);
      expect(await itemText(item)).toContain('残り 1 日');
      expect(await item.getByRole('button', { name: RESTORE_NAME, exact: true }).count()).toBe(1);

      // Nothing but the path, the remaining days and the name of the button in the item (no date of the deletion either)
      const squeeze = (text: string): string => text.replace(/\s+/g, '');
      const residue = squeeze(await item.innerText())
        .replaceAll(squeeze(RESTORE_NAME), '')
        .replaceAll(squeeze(DELETED), '')
        .replaceAll(squeeze('残り 1 日'), '');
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
    `F-004/AC-24 F-004/AC-29 [5] ${engine}: 「docs/a.txt を復元」を押すと、項目が消えて「ゴミ箱は空です」になり、ファイルが削除前のパスへ戻り、「ファイル」へ戻ると一覧に a.txt が在る`,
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

      await screenButtonOf(page, 'ファイル').click();

      await expect.poll(() => screenButtonOf(page, 'ファイル').getAttribute('aria-current'), WAIT).toBe('page');
      await expect.poll(() => listOf(page).isVisible(), WAIT).toBe(true);
      // The list is fetched again for the current directory (docs)
      await expectRows(page, DOCS);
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
    `F-004/AC-26 F-004/AC-29 [7] ${engine}: キーボードだけで、docs へ移動して a.txt を Delete で削除し、「ゴミ箱」を開いて復元でき、フォーカスが body に落ちない`,
    async () => {
      const opened = await open();
      const { page, stack } = opened;
      await openScreen(opened);

      // Tab reaches the list; the arrow keys and Enter move into docs
      expect(await pressUntil(page, 'Tab', MAX_PRESSES, async () => (await activeRole(page)) === 'listbox')).toBe(true);
      await selectWithArrowDown(page, 'docs');
      await page.keyboard.press('Enter');
      await expectRows(page, DOCS);

      await selectWithArrowDown(page, 'a.txt');
      await page.keyboard.press('Delete');

      await expectRows(page, DOCS_WITHOUT_A);
      await expect.poll(() => sourceContent(stack, DELETED), WAIT).toBeNull();
      await expect.poll(() => statusText(page), WAIT).toBe(MOVED_MESSAGE);
      await expect.poll(() => trashContents(stack), WAIT).toEqual(['alpha']);
      await expect.poll(() => focusIsLost(page), WAIT).toBe(false);

      // Tab or Shift+Tab reaches the button `ゴミ箱`, Enter opens the screen of the trash
      expect(await focusWithTab(page, screenButtonOf(page, 'ゴミ箱'))).toBe(true);
      await page.keyboard.press('Enter');

      await expect.poll(() => screenButtonOf(page, 'ゴミ箱').getAttribute('aria-current'), WAIT).toBe('page');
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
    `F-004/AC-26 F-004/AC-29 [8] ${engine}: Delete キーは、行が選ばれていないときとディレクトリの行が選ばれているときは、何も消さない`,
    async () => {
      const opened = await open();
      const { page, stack } = opened;
      await openScreen(opened);
      expect(await pressUntil(page, 'Tab', MAX_PRESSES, async () => (await activeRole(page)) === 'listbox')).toBe(true);

      // No row is selected yet (the first row is a directory in any case)
      await page.keyboard.press('Delete');

      // The directory docs is selected
      await selectWithArrowDown(page, 'docs');
      expect(await rowOf(page, 'docs').getAttribute('data-kind')).toBe('directory');
      await page.keyboard.press('Delete');

      // The moves below pass through the server after the key: what the key would have done is done by then
      await page.keyboard.press('Enter');
      await expectRows(page, DOCS);
      await selectWithArrowDown(page, 'sub');
      await page.keyboard.press('Delete');
      await page.keyboard.press('Enter');
      await expectRows(page, SUB);

      expect(filesBelow(stack.sourceDir)).toEqual(ALL_FILES);
      expect(filesBelow(stack.trashDir)).toEqual([]);
      expect(await statusText(page)).toBe('');
      expect(await alertText(page)).toBe('');
      expectQuiet(opened);
    },
    TEST_TIMEOUT,
  );
});
