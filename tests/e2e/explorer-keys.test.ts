// エクスプローラー準拠の画面の、選択とキーの操作を、実物のサーバーにつないで chromium・firefox・webkit のそれぞれで確かめる
// (F-006 基準 25・26)。ファイルを変えるキーは、画面とディスクの両方を確かめる。
import * as fs from 'node:fs';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BROWSERS,
  QUIET_MS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  buttonOf,
  choose,
  clickBlank,
  closePage,
  commandOf,
  detailsOf,
  diskPath,
  expectDisk,
  expectItems,
  expectPlace,
  expectSelected,
  footerOf,
  invoke,
  itemOf,
  nameFieldOf,
  nameOf,
  onDisk,
  openFolder,
  openPage,
  openSite,
  pathsOf,
  place,
  previewOf,
  searchFieldOf,
  selectItems,
  squeeze,
  trashed,
} from './explorer-harness.js';
import type { Files, Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

const pick = (...names: string[]): string[] => names.map((name) => `pick/${name}`);
/** In the order of the list: the folder first, then the files by the name */
const PICK = pick('sub', 'a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt');

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  stack = await site.start({ ...Object.fromEntries(PICK.slice(1).map((relative) => [relative, relative])), 'pick/sub/deep/f.txt': 'f' });
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

describe.each(BROWSERS)('エクスプローラーの選択とキー × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

  async function open(folder: string): Promise<Page> {
    session = await openPage(browser, stack);
    await openFolder(session.page, folder);
    return session.page;
  }
  /** Makes a folder of this test, and opens it */
  async function openOwn(name: string, files: Files): Promise<{ page: Page; folder: string }> {
    const folder = `${engine}-${name}`;
    place(stack, folder, files);
    return { page: await open(folder), folder };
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
    await closePage(opened);
  });

  it(
    `(F-006 基準 25) ${engine}: クリックで 1 つ、Ctrl で足し引き、Shift で範囲を選び、余白のクリックで解除し、選択の数が下に出る`,
    async () => {
      const page = await open('pick');
      await choose(page, '表示', '詳細');
      await expectSelected(page, []);
      await nameOf(page, 'pick/a.txt').click();
      await expectSelected(page, pick('a.txt'));
      await nameOf(page, 'pick/b.txt').click();
      await expectSelected(page, pick('b.txt'));
      await nameOf(page, 'pick/d.txt').click({ modifiers: ['Shift'] });
      await expectSelected(page, pick('b.txt', 'c.txt', 'd.txt'));
      await nameOf(page, 'pick/c.txt').click({ modifiers: ['Control'] });
      await expectSelected(page, pick('b.txt', 'd.txt'));
      await nameOf(page, 'pick/sub').click({ modifiers: ['Control'] });
      await expectSelected(page, pick('b.txt', 'd.txt', 'sub'));
      await expect.poll(async () => squeeze(await footerOf(page).innerText()), WAIT).toMatch(/6 個の項目.*3 個の項目を選択/);

      await clickBlank(page);
      await expectSelected(page, []);
      await expect.poll(async () => squeeze(await footerOf(page).innerText()), WAIT).not.toContain('選択');
    },
    TEST_TIMEOUT,
  );

  it.each(['詳細', '一覧'])(
    `(F-006 基準 25) ${engine} × %s: ↑・↓・Home・End で選択が動き、Shift と一緒なら範囲になる`,
    async (display) => {
      const page = await open('pick');
      await choose(page, '表示', display);
      expect(await pathsOf(page)).toEqual(PICK);
      await selectItems(page, pick('b.txt'));
      await page.keyboard.press('ArrowDown');
      await expectSelected(page, pick('c.txt'));
      await page.keyboard.press('Shift+ArrowDown');
      await expectSelected(page, pick('c.txt', 'd.txt'));
      await page.keyboard.press('Home');
      await expectSelected(page, pick('sub'));
      await page.keyboard.press('End');
      await expectSelected(page, pick('e.txt'));
      await page.keyboard.press('ArrowUp');
      await expectSelected(page, pick('d.txt'));
      await page.keyboard.press('Shift+Home');
      await expectSelected(page, pick('sub', 'a.txt', 'b.txt', 'c.txt', 'd.txt'));
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 25・26) ${engine}: Ctrl+A と「もっと見る」のメニューで、全部の選択・解除・切り替えができる`,
    async () => {
      const page = await open('pick');
      await selectItems(page, pick('a.txt'));
      await page.keyboard.press('Control+A');
      await expectSelected(page, PICK);
      await invoke(page, 'もっと見る', '選択解除');
      await expectSelected(page, []);
      await selectItems(page, pick('a.txt', 'sub'));
      await invoke(page, 'もっと見る', '選択の切り替え');
      await expectSelected(page, pick('b.txt', 'c.txt', 'd.txt', 'e.txt'));
      await invoke(page, 'もっと見る', 'すべて選択');
      await expectSelected(page, PICK);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 25) ${engine}: 選択の要るコマンドは、選択が無い間は無効で、選ぶと有効になる`,
    async () => {
      const page = await open('pick');
      const disabled = async (): Promise<boolean[]> => await Promise.all(['切り取り', 'コピー', '名前の変更', '削除'].map((name) => commandOf(page, name).isDisabled()));
      await expect.poll(disabled, WAIT).toEqual([true, true, true, true]);
      expect(await commandOf(page, '共有').isDisabled()).toBe(true);
      await selectItems(page, pick('a.txt'));
      await expect.poll(disabled, WAIT).toEqual([false, false, false, false]);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 26) ${engine}: Enter とダブルクリックで、フォルダーは移動し、ファイルは窓の全体のプレビューを出す(F-007 基準 20)。Alt+P と Alt+Shift+P で右の表示を出し入れする`,
    async () => {
      const page = await open('pick');
      expect(await previewOf(page).isVisible()).toBe(true);
      await selectItems(page, pick('a.txt'));
      await page.keyboard.press('Alt+P');
      await expect.poll(() => previewOf(page).isVisible(), WAIT).toBe(false);
      const full = page.getByRole('dialog', { name: 'a.txt', exact: true }).or(page.getByRole('dialog', { name: 'b.txt', exact: true }));
      await page.keyboard.press('Enter');
      await expect.poll(async () => squeeze((await full.allInnerTexts()).join(' ')), WAIT).toContain('a.txt');
      await page.keyboard.press('Escape');
      await expect.poll(() => full.count(), WAIT).toBe(0);
      await page.keyboard.press('Alt+P');
      await expect.poll(() => previewOf(page).isVisible(), WAIT).toBe(true);

      await page.keyboard.press('Alt+Shift+P');
      await expect.poll(() => detailsOf(page).isVisible(), WAIT).toBe(true);
      expect(await previewOf(page).isVisible()).toBe(false);
      await page.keyboard.press('Alt+Shift+P');
      await expect.poll(() => detailsOf(page).isVisible(), WAIT).toBe(false);
      await nameOf(page, 'pick/b.txt').dblclick();
      await expect.poll(async () => squeeze((await full.allInnerTexts()).join(' ')), WAIT).toContain('b.txt');
      await page.keyboard.press('Escape');
      await expect.poll(() => full.count(), WAIT).toBe(0);
      await expectPlace(page, 'pick');

      await selectItems(page, pick('sub'));
      await page.keyboard.press('Enter');
      await expectPlace(page, 'pick/sub');
      await expectItems(page, ['pick/sub/deep']);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 26) ${engine}: Backspace と Alt+← で戻り、Alt+→ で進み、Alt+↑ で上へ移る`,
    async () => {
      const page = await open('pick/sub/deep');
      await page.keyboard.press('Backspace');
      await expectPlace(page, 'pick/sub');
      await page.keyboard.press('Alt+ArrowLeft');
      await expectPlace(page, 'pick');
      await page.keyboard.press('Alt+ArrowRight');
      await expectPlace(page, 'pick/sub');
      await page.keyboard.press('Alt+ArrowUp');
      await expectPlace(page, 'pick');
      // Up is a new move, so there is no way forward, and back leads to the folder below
      expect(await buttonOf(page, '進む').isDisabled()).toBe(true);
      await page.keyboard.press('Backspace');
      await expectPlace(page, 'pick/sub');
      await expectItems(page, ['pick/sub/deep']);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 26) ${engine}: Ctrl+E・Ctrl+F は検索欄、Alt+D はアドレスの入力欄へ移り、入力欄の中のキーは文字だけを変えて、ファイルと場所を変えない`,
    async () => {
      const { page, folder } = await openOwn('typing', { 'a.txt': 'a', 'b.txt': 'b' });
      const paths = [`${folder}/a.txt`, `${folder}/b.txt`];
      const field = searchFieldOf(page);
      const focused = (): Promise<boolean> => field.evaluate((element) => element === document.activeElement);
      for (const key of ['Control+E', 'Control+F']) {
        await selectItems(page, [paths[0] as string]);
        expect(await focused()).toBe(false);
        await page.keyboard.press(key);
        await expect.poll(focused, WAIT).toBe(true);
      }

      await page.keyboard.type('words');
      await page.keyboard.press('Backspace');
      expect(await field.inputValue()).toBe('word');
      await page.keyboard.press('Home');
      await page.keyboard.press('Delete');
      expect(await field.inputValue()).toBe('ord');
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Delete');
      expect(await field.inputValue()).toBe('');
      await page.waitForTimeout(QUIET_MS);
      await expectSelected(page, [paths[0] as string]);
      await expectItems(page, paths);
      await expectPlace(page, folder);
      expect(onDisk(stack, folder)).toEqual({ 'a.txt': 'a', 'b.txt': 'b' });

      await page.keyboard.press('Alt+D');
      const address = page.getByRole('textbox', { name: 'アドレス', exact: true });
      await expect.poll(() => address.inputValue(), WAIT).toBe(folder);
      expect(await address.evaluate((element) => element === document.activeElement)).toBe(true);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 26) ${engine}: F5 で、画面の外で変わったフォルダーの中身が出る`,
    async () => {
      const { page, folder } = await openOwn('refresh', { 'old.txt': 'old' });
      await selectItems(page, [`${folder}/old.txt`]);
      place(stack, folder, { 'new.txt': 'new' });
      await page.keyboard.press('F5');
      await expectItems(page, [`${folder}/new.txt`, `${folder}/old.txt`]);
      fs.rmSync(diskPath(stack, `${folder}/new.txt`), { maxRetries: 10, retryDelay: 100 });
      await buttonOf(page, '最新の情報に更新').click();
      await expectItems(page, [`${folder}/old.txt`]);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 26) ${engine}: F2 で名前を編集し、拡張子を除いた部分が選ばれていて、Enter で変わり、Esc では変わらない`,
    async () => {
      const { page, folder } = await openOwn('rename', { 'report.final.txt': 'report' });
      await selectItems(page, [`${folder}/report.final.txt`]);
      await page.keyboard.press('F2');
      const field = nameFieldOf(page);
      await expect.poll(() => field.inputValue(), WAIT).toBe('report.final.txt');
      const selection = (): Promise<string> => field.evaluate((element) => (element as HTMLInputElement).value.slice((element as HTMLInputElement).selectionStart ?? 0, (element as HTMLInputElement).selectionEnd ?? 0));
      await expect.poll(selection, WAIT).toBe('report.final');
      await page.keyboard.type('thrown away');
      await page.keyboard.press('Escape');
      await expect.poll(() => field.count(), WAIT).toBe(0);
      await expectItems(page, [`${folder}/report.final.txt`]);
      expect(onDisk(stack, folder)).toEqual({ 'report.final.txt': 'report' });

      await selectItems(page, [`${folder}/report.final.txt`]);
      await page.keyboard.press('F2');
      await expect.poll(selection, WAIT).toBe('report.final');
      await page.keyboard.type('要約');
      await page.keyboard.press('Enter');
      await expectItems(page, [`${folder}/要約.txt`]);
      await expectDisk(stack, folder, { '要約.txt': 'report' });
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 26) ${engine}: Delete は、フォルダーも含めて選んだ全部をゴミ箱へ移し、選択が無ければ何もしない。Ctrl+Z で元に戻る`,
    async () => {
      const files = { 'a.txt': `${engine} delete a`, 'b.txt': `${engine} delete b`, 'sub/c.txt': `${engine} delete c` };
      const { page, folder } = await openOwn('delete', files);
      await page.keyboard.press('Delete');
      await page.waitForTimeout(QUIET_MS);
      expect(onDisk(stack, folder)).toEqual(files);

      await selectItems(page, [`${folder}/a.txt`, `${folder}/sub`]);
      await page.keyboard.press('Delete');
      await expectItems(page, [`${folder}/b.txt`]);
      await expectDisk(stack, folder, { 'b.txt': files['b.txt'] });
      expect([trashed(stack, files['a.txt']), trashed(stack, files['sub/c.txt'])]).toEqual([1, 1]);

      await page.keyboard.press('Control+Z');
      await expectItems(page, [`${folder}/a.txt`, `${folder}/b.txt`, `${folder}/sub`]);
      await expectDisk(stack, folder, files);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 26) ${engine}: Ctrl+C と Ctrl+V でコピー、Ctrl+X と Ctrl+V で移動し、Esc で切り取りを取り消す`,
    async () => {
      const { page, folder } = await openOwn('clipboard', { 'copy.txt': 'copied', 'cut.txt': 'cut', 'to/': '' });
      const cut = itemOf(page, `${folder}/cut.txt`);
      const isCut = (): Promise<boolean> => cut.evaluate((element) => element.hasAttribute('data-cut'));

      await selectItems(page, [`${folder}/cut.txt`]);
      await page.keyboard.press('Control+X');
      await expect.poll(isCut, WAIT).toBe(true);
      await page.keyboard.press('Escape');
      await expect.poll(isCut, WAIT).toBe(false);
      await expect.poll(() => commandOf(page, '貼り付け').isDisabled(), WAIT).toBe(true);

      await selectItems(page, [`${folder}/copy.txt`]);
      await page.keyboard.press('Control+C');
      await nameOf(page, `${folder}/to`).dblclick();
      await expectPlace(page, `${folder}/to`);
      await page.keyboard.press('Control+V');
      await expectItems(page, [`${folder}/to/copy.txt`]);
      await expectDisk(stack, folder, { 'copy.txt': 'copied', 'cut.txt': 'cut', 'to/copy.txt': 'copied' });

      await page.keyboard.press('Backspace');
      await selectItems(page, [`${folder}/cut.txt`]);
      await page.keyboard.press('Control+X');
      await nameOf(page, `${folder}/to`).dblclick();
      await expectPlace(page, `${folder}/to`);
      await page.keyboard.press('Control+V');
      await expectItems(page, [`${folder}/to/copy.txt`, `${folder}/to/cut.txt`]);
      await expectDisk(stack, folder, { 'copy.txt': 'copied', 'to/copy.txt': 'copied', 'to/cut.txt': 'cut' });
    },
    TEST_TIMEOUT,
  );
});
