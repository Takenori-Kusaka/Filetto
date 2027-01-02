// 失敗の理由を出す帯・使えない名前の断り・フォルダーだけを選んだときの右の領域(F-007 基準 31・34・36)を、
// 実際のサーバーにつないで、chromium・firefox・webkit のそれぞれで確かめる。
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BROWSERS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  alertText,
  buttonOf,
  closePage,
  commandOf,
  detailsOf,
  expectDisk,
  expectItems,
  expectPlace,
  folderNameOf,
  itemsOf,
  nameFieldOf,
  nameOf,
  onDisk,
  openFolder,
  openPage,
  openSite,
  place,
  previewOf,
  selectItems,
  squeeze,
} from './explorer-harness.js';
import type { Files, Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 1144, height: 800 };
const INSIDE = /outer.*自分の中へは入れられません/;
const MISSING = /nowhere.*見つかりません/;
const SIZE = /バイト|[KMG]B/;

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  stack = await site.start({ 'readme.txt': 'readme', 'elsewhere/b.txt': 'b' });
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

const barOf = (page: Page): Locator => page.getByRole('alert').filter({ visible: true });
const toolbarOf = (page: Page): Locator => page.getByRole('toolbar', { name: 'コマンド バー', exact: true });

/** The height that the places of the alerts take while nothing is reported (an element that is only for screen readers is about one pixel) */
const heightOfAlerts = (page: Page): Promise<number> =>
  page.locator('[role="alert"]').evaluateAll((alerts) => Math.max(0, ...alerts.map((alert) => alert.getBoundingClientRect().height)));

/** From the command bar to the list, in pixels */
async function gapOf(page: Page): Promise<number> {
  const [toolbar, items] = [await toolbarOf(page).boundingBox(), await itemsOf(page).boundingBox()];
  if (toolbar === null || items === null) throw new Error('コマンド バーか一覧が見えていません');
  return Math.round(items.y - (toolbar.y + toolbar.height));
}

/** The bar with the reason is below the command bar, above the list (if there is one), and inside of the window */
async function expectBar(page: Page, reason: RegExp): Promise<void> {
  await expect.poll(() => alertText(page), WAIT).toMatch(reason);
  await expect
    .poll(async () => {
      if ((await barOf(page).count()) !== 1) return `見える alert が ${await barOf(page).count()} 個`;
      const [bar, toolbar] = [await barOf(page).boundingBox(), await toolbarOf(page).boundingBox()];
      const items = (await itemsOf(page).isVisible()) ? await itemsOf(page).boundingBox() : null;
      if (bar === null || toolbar === null) return 'どちらかが見えていません';
      const trouble: string[] = [];
      const below = bar.y - (toolbar.y + toolbar.height);
      if (below < -1 || below > 80) trouble.push(`コマンド バーの下端から ${below}`);
      if (items !== null && bar.y + bar.height > items.y + 1) trouble.push(`帯の下端 ${bar.y + bar.height} が一覧の上端 ${items.y} より下`);
      if (bar.x < -1 || bar.x + bar.width > (page.viewportSize()?.width ?? 0) + 1) trouble.push(`窓の外: 横 ${bar.x}〜${bar.x + bar.width}`);
      return trouble.join('、');
    }, WAIT)
    .toBe('');
}

async function expectNoBar(page: Page): Promise<void> {
  await expect.poll(() => alertText(page), WAIT).toBe('');
  await expect.poll(() => heightOfAlerts(page), WAIT).toBeLessThanOrEqual(1);
}

async function enterMissing(page: Page): Promise<void> {
  await page.keyboard.press('Alt+D');
  await page.getByRole('textbox', { name: 'アドレス', exact: true }).fill('書類/nowhere');
  await page.keyboard.press('Enter');
}

const closeBar = (page: Page): Promise<void> => buttonOf(page, '閉じる').click();

describe.each(BROWSERS)('失敗の知らせと選択の表示 × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

  /** Makes a folder of this test, and opens it */
  async function openOwn(name: string, files: Files, size = WIDE): Promise<{ page: Page; folder: string }> {
    const folder = `${engine}-${name}`;
    place(stack, folder, files);
    session = await openPage(browser, stack);
    await session.page.setViewportSize(size);
    await openFolder(session.page, folder);
    return { page: session.page, folder };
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

  it.each([WIDE, NARROW])(
    `F-007/AC-36 ${engine} × 幅 $width: 自分の中への貼り付けの失敗は、一覧の上の帯に理由が出て、項目を選べ、「閉じる」か、ほかのフォルダーを開くと消え、もう一度失敗するとまた出る`,
    async (size) => {
      const files = { 'outer/inner/deep.txt': 'deep', 'outer/note.txt': 'note' };
      const { page, folder } = await openOwn(`bar-${size.width}`, files, size);
      const inside = [`${folder}/outer/inner`, `${folder}/outer/note.txt`];
      await selectItems(page, [`${folder}/outer`]);
      await commandOf(page, 'コピー').click();
      await nameOf(page, `${folder}/outer`).dblclick();
      await expectPlace(page, `${folder}/outer`);
      await expectItems(page, inside);
      await expectNoBar(page);
      const gap = await gapOf(page);

      await commandOf(page, '貼り付け').click();
      await expectBar(page, INSIDE);
      await closeBar(page);
      await expectNoBar(page);
      await expect.poll(() => gapOf(page), WAIT).toBe(gap);

      await commandOf(page, '貼り付け').click();
      await expectBar(page, INSIDE);
      await selectItems(page, [`${folder}/outer/note.txt`]);

      await commandOf(page, '貼り付け').click();
      await expectBar(page, INSIDE);
      await folderNameOf(page, 'elsewhere').click();
      await expectPlace(page, 'elsewhere');
      await expectItems(page, ['elsewhere/b.txt']);
      await expectNoBar(page);
      expect(await gapOf(page)).toBe(gap);
      expect(onDisk(stack, folder)).toEqual(files);
    },
    TEST_TIMEOUT,
  );

  it.each([WIDE, NARROW])(
    `F-007/AC-36 ${engine} × 幅 $width: 無い場所を指定した失敗も、帯に理由が出て、「閉じる」か、ほかのフォルダーを開くと消え、もう一度失敗するとまた出る`,
    async (size) => {
      const { page } = await openOwn(`missing-${size.width}`, { 'a.txt': 'a' }, size);
      await expectNoBar(page);
      await enterMissing(page);
      await expectBar(page, MISSING);
      await closeBar(page);
      await expectNoBar(page);

      await enterMissing(page);
      await expectBar(page, MISSING);
      await folderNameOf(page, 'elsewhere').click();
      await expectPlace(page, 'elsewhere');
      await expectNoBar(page);
      await selectItems(page, ['elsewhere/b.txt']);
    },
    TEST_TIMEOUT,
  );

  it.each([
    { what: 'ファイル', item: 'a.txt' },
    { what: 'フォルダー', item: 'sub' },
  ])(
    `F-007/AC-34 ${engine}: $what に使えない名前を付けようとすると、入力欄に接して、使えない文字を添えた断りが出て、入力した名前が残り、ディスクは変わらない`,
    async ({ item }) => {
      const files = { 'a.txt': 'a', 'sub/b.txt': 'b' };
      const { page, folder } = await openOwn(`name-${item === 'sub' ? 'folder' : 'file'}`, files);
      const reason = page.getByText('この名前は使えません').filter({ visible: true });
      for (const name of ['a?b.txt', 'CON']) {
        await selectItems(page, [`${folder}/${item}`]);
        await commandOf(page, '名前の変更').click();
        await nameFieldOf(page).fill(name);
        await page.keyboard.press('Enter');

        await expect.poll(() => reason.count(), { ...WAIT, message: name }).toBe(1);
        const text = await reason.innerText();
        expect([...'\\/:*?"<>|'].filter((sign) => !text.includes(sign)), `${name} の断り「${text}」に無い文字`).toEqual([]);
        await expect
          .poll(async () => {
            const [field, told] = [await nameFieldOf(page).boundingBox(), await reason.boundingBox()];
            if (field === null || told === null) return 'どちらかが見えていません';
            const gap = Math.max(told.y - (field.y + field.height), field.y - (told.y + told.height));
            const overlap = Math.min(told.x + told.width, field.x + field.width) - Math.max(told.x, field.x);
            return gap <= 12 && overlap > 0 ? '接している' : `縦の間 ${gap}、横の重なり ${overlap}`;
          }, WAIT)
          .toBe('接している');
        expect(await nameFieldOf(page).inputValue()).toBe(name);
        await expectDisk(stack, folder, files);

        await page.keyboard.press('Escape');
        await expect.poll(() => nameFieldOf(page).count(), WAIT).toBe(0);
        await expectItems(page, [`${folder}/a.txt`, `${folder}/sub`]);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-31 ${engine}: フォルダーだけを選ぶと、右の領域は選んだ数だけを出し、ファイルも選ぶと、ファイルの大きさの合計も出す`,
    async () => {
      const { page, folder } = await openOwn('sizes', { 'one/a.txt': 'x'.repeat(5000), 'two/': '', 'empty.txt': '', 'file.txt': 'x'.repeat(2048) });
      const pane = previewOf(page).or(detailsOf(page));
      const textOf = async (): Promise<string> => {
        const tabs = await pane.getByRole('tab').allInnerTexts();
        return squeeze(tabs.reduce((text, tab) => text.replace(tab, ''), await pane.innerText()));
      };
      for (const tab of ['プレビュー', '詳細']) {
        await pane.getByRole('tab', { name: tab, exact: true }).click();
        await selectItems(page, [`${folder}/file.txt`, `${folder}/one`]);
        await expect.poll(textOf, { ...WAIT, message: tab }).toMatch(/2 個の項目を選択.*(?:2(?:\.0)? KB|2,?048 バイト)/);
        await selectItems(page, [`${folder}/one`, `${folder}/two`]);
        await expect.poll(textOf, { ...WAIT, message: tab }).toBe('2 個の項目を選択');
        expect(await pane.innerText()).not.toMatch(SIZE);
        // A file without content is a file all the same
        await selectItems(page, [`${folder}/empty.txt`, `${folder}/two`]);
        await expect.poll(textOf, { ...WAIT, message: tab }).toMatch(/2 個の項目を選択.*\b0 (?:バイト|KB)/);
      }
    },
    TEST_TIMEOUT,
  );
});
