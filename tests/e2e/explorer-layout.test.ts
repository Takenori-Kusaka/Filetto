// 絞り込みの見せ方・アドレス バー・列の幅・右の領域・再読み込み・タブの名前・暗い表示(F-007 基準 22〜26・30〜32)を、
// 実際のサーバーにつないで、chromium・firefox・webkit のそれぞれで確かめる。
import * as fs from 'node:fs';
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BROWSERS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  alertText,
  buttonOf,
  choose,
  closePage,
  commandOf,
  detailsOf,
  diskPath,
  expectItems,
  expectPlace,
  folderNameOf,
  itemOf,
  itemsOf,
  nameOf,
  openFolder,
  openPage,
  openSite,
  place,
  placeTabsOf,
  previewOf,
  searchFieldOf,
  selectItems,
  squeeze,
  untilSearchable,
} from './explorer-harness.js';
import type { Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

const LONG = 'とても長い名前のフォルダー 2026 年度の決算と来年度の計画に関わる資料のすべて その 1';
const MANY = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`many/${String(index).padStart(2, '0')} 名前の長いファイル 2026 年度の計画の資料.txt`, 'x'.repeat(2000 + index)]));
const FILES = {
  ...MANY,
  'docs/sub/deep/c.txt': 'c',
  'docs/a.txt': 'a',
  'kinds/a.txt': 'a',
  'kinds/b.txt': 'b',
  'kinds/c.md': 'c',
  'kinds/d.bin': 'd',
  'kinds/sub/e.txt': 'e',
  'sizes/big.txt': 'b'.repeat(3000),
  'sizes/small.md': 's'.repeat(1096),
  'sizes/sub/inner.txt': 'i'.repeat(7777),
  [`${LONG}/x.txt`]: 'x',
  'readme.txt': 'readme',
};
const ROOT = ['docs', 'kinds', 'many', 'sizes', LONG, 'readme.txt'];
const NARROW = { width: 1144, height: 800 };
const COLUMNS = ['名前', '更新日時', '種類', 'サイズ'];

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  stack = await site.start(FILES);
  // The marks of the files that wait are not the matter here
  await untilSearchable(stack, 'readme', 1);
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

describe.each(BROWSERS)('画面の使い勝手 × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

  async function open(on: Stack = stack): Promise<Page> {
    session = await openPage(browser, on);
    return session.page;
  }
  async function typeAddress(page: Page, text: string): Promise<void> {
    await page.keyboard.press('Alt+D');
    await page.getByRole('textbox', { name: 'アドレス', exact: true }).fill(text);
    await page.keyboard.press('Enter');
  }
  const tabNames = async (page: Page): Promise<string[]> => (await placeTabsOf(page).allInnerTexts()).map(squeeze);
  const isShown = (page: Page, text: string): Promise<number> => page.getByText(text, { exact: true }).filter({ visible: true }).count();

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
    `F-007/AC-22 ${engine}: 種類で絞り込んでいる間だけ、「フィルター」のボタンの見た目が変わり、「N 個中 M 個を表示」と出る`,
    async () => {
      const page = await open();
      await openFolder(page, 'kinds');
      const look = async (): Promise<string> => {
        await page.mouse.move(5, 795);
        return await commandOf(page, 'フィルター').evaluate((button) => [getComputedStyle(button).backgroundColor, getComputedStyle(button).color].join(' '));
      };
      await expect.poll(() => isShown(page, '5 個の項目'), WAIT).toBe(1);
      const before = await look();

      await choose(page, 'フィルター', 'テキスト ドキュメント');
      await expectItems(page, ['kinds/a.txt', 'kinds/b.txt']);
      await expect.poll(() => isShown(page, '5 個中 2 個を表示'), WAIT).toBe(1);
      await expect.poll(look, WAIT).not.toBe(before);
      expect(await isShown(page, '5 個の項目')).toBe(0);

      await choose(page, 'フィルター', 'すべて');
      await expect.poll(() => isShown(page, '5 個の項目'), WAIT).toBe(1);
      await expect.poll(look, WAIT).toBe(before);
      expect(await page.getByText(/個中/).filter({ visible: true }).count()).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-23 ${engine}: アドレスに「書類」から始まる場所を入れると、その場所が開き、無い場所なら、入れた場所を含む知らせが出る`,
    async () => {
      const page = await open();
      await typeAddress(page, '書類/docs/sub');
      await expectPlace(page, 'docs/sub');
      await expectItems(page, ['docs/sub/deep']);
      await typeAddress(page, '書類');
      await expectPlace(page, '');
      await expectItems(page, ROOT);
      await typeAddress(page, '書類/docs/');
      await expectPlace(page, 'docs');
      expect(await alertText(page)).toBe('');

      for (const missing of ['書類/docs/no such place', '書類/nowhere']) {
        await typeAddress(page, missing);
        await expect.poll(() => alertText(page), WAIT).toContain(missing);
      }
    },
    TEST_TIMEOUT,
  );

  /** What is wrong with the columns; '' while all of them are inside of the area of the list, without moving it sideways */
  async function troubleOf(page: Page): Promise<string> {
    return await itemsOf(page).evaluate((grid, names) => {
      let area = grid.parentElement;
      while (area !== null && !/auto|scroll/.test(getComputedStyle(area).overflowX)) area = area.parentElement;
      if (area === null) return '一覧の領域が見つかりません';
      const left = area.getBoundingClientRect().left;
      const right = left + area.clientWidth;
      const trouble: string[] = [];
      if (area.scrollWidth > area.clientWidth) trouble.push(`横に動く(${area.scrollWidth} > ${area.clientWidth})`);
      if (document.documentElement.scrollWidth > document.documentElement.clientWidth) trouble.push('ページが横に動く');
      const headers = [...grid.querySelectorAll('[role="columnheader"]')];
      if (headers.map((header) => header.textContent?.trim()).join() !== names.join()) trouble.push(`列: ${headers.map((header) => header.textContent).join()}`);
      for (const box of [...headers, ...(grid.querySelector('[data-path]')?.querySelectorAll('[role="gridcell"]') ?? [])]) {
        const { left: from, right: to, width } = box.getBoundingClientRect();
        if (width < 20 || from < left - 1 || to > right + 1) trouble.push(`${box.textContent}: ${from}〜${to}(領域は ${left}〜${right})`);
      }
      // The date and the size can be read to their ends
      for (const index of [1, 3]) {
        const cell = grid.querySelector('[data-path]')?.querySelectorAll('[role="gridcell"]')[index];
        const range = document.createRange();
        if (cell === undefined) continue;
        range.selectNodeContents(cell);
        if (range.getBoundingClientRect().right > cell.getBoundingClientRect().right + 1) trouble.push(`${cell.textContent} が切れている`);
      }
      return trouble.join('、');
    }, COLUMNS);
  }
  const headerOf = (page: Page, name: string): Locator => page.getByRole('columnheader', { name: new RegExp(`^${name}`) });
  const widthsOf = async (page: Page): Promise<number[]> => await Promise.all(COLUMNS.map(async (name) => Math.round((await headerOf(page, name).boundingBox())?.width ?? 0)));
  async function drag(page: Page, name: string, by: number): Promise<void> {
    const box = await headerOf(page, name).boundingBox();
    if (box === null) throw new Error('列の見出しが見えていません');
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 2 + by, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
  }

  it(
    `F-007/AC-24 ${engine}: 窓の幅が 1,144 画素のとき、詳細の表示の 4 つの列が、横に動かさずに見える`,
    async () => {
      const page = await open();
      await page.setViewportSize(NARROW);
      await expect.poll(() => troubleOf(page), WAIT).toBe('');
      // Enough items for a vertical scroll bar
      await openFolder(page, 'many');
      await expect.poll(() => troubleOf(page), WAIT).toBe('');
      await page.reload();
      await expectPlace(page, 'many');
      await itemsOf(page).locator('[data-path]').first().waitFor();
      await expect.poll(() => troubleOf(page), WAIT).toBe('');
    },
    TEST_TIMEOUT,
  );

  // In a narrow window the columns have no room to grow, so only a smaller one is tried there
  it.each([
    { width: NARROW.width, column: '名前', by: -40 },
    { width: 1440, column: '名前', by: -70 },
    { width: 1440, column: '種類', by: 20 },
  ])(
    `F-007/AC-24 ${engine}: 窓の幅が $width 画素のとき、「$column」の幅を $by 画素変えると、ほかの場所・検索・ごみ箱へ移って戻った後も、その幅のまま`,
    async ({ width, column, by }) => {
      const page = await open();
      await page.setViewportSize({ width, height: 800 });
      await openFolder(page, 'docs');
      await expect.poll(() => troubleOf(page), WAIT).toBe('');
      const at = COLUMNS.indexOf(column);
      const before = (await widthsOf(page))[at] ?? 0;
      await drag(page, column, by);
      await expect.poll(async () => Math.abs(((await widthsOf(page))[at] ?? 0) - before - by), WAIT).toBeLessThanOrEqual(3);
      const changed = (await widthsOf(page))[at] ?? 0;
      const expectKept = (where: string): Promise<void> => expect.poll(async () => Math.abs(((await widthsOf(page))[at] ?? 0) - changed), { ...WAIT, message: where }).toBeLessThanOrEqual(2);
      if (width === NARROW.width) await expect.poll(() => troubleOf(page), WAIT).toBe('');

      await nameOf(page, 'docs/sub').dblclick();
      await expectItems(page, ['docs/sub/deep']);
      await expectKept('中のフォルダー');
      await folderNameOf(page, 'kinds').click();
      await expectItems(page, ['a.txt', 'b.txt', 'c.md', 'd.bin', 'sub'].map((name) => `kinds/${name}`));
      await expectKept('木で選んだフォルダー');
      await buttonOf(page, 'ごみ箱').click();
      await page.getByText('ごみ箱は空です').waitFor();
      await folderNameOf(page, 'docs').click();
      await expectItems(page, ['docs/a.txt', 'docs/sub']);
      await expectKept('ごみ箱から戻ったフォルダー');
      await searchFieldOf(page).fill('nosuchword');
      await page.keyboard.press('Enter');
      await buttonOf(page, '検索を閉じる').click();
      await expectItems(page, ['docs/a.txt', 'docs/sub']);
      await expectKept('検索から戻ったフォルダー');
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-25 ${engine}: 右の領域のタブで、プレビューと詳細を切り替えられる`,
    async () => {
      const page = await open();
      await openFolder(page, 'kinds');
      await selectItems(page, ['kinds/a.txt']);
      const pane = previewOf(page).or(detailsOf(page));
      const tab = (name: string): Locator => pane.getByRole('tab', { name, exact: true });
      const chosen = async (): Promise<Array<string | null>> => await Promise.all(['プレビュー', '詳細'].map((name) => tab(name).getAttribute('aria-selected')));
      expect(await pane.getByRole('tab').count()).toBe(2);
      expect(await chosen()).toEqual(['true', 'false']);
      expect(await pane.innerText()).not.toContain('ファイルの場所');

      await tab('詳細').click();
      await expect.poll(chosen, WAIT).toEqual(['false', 'true']);
      await expect.poll(async () => squeeze(await pane.innerText()), WAIT).toMatch(/a\.txt.*ファイルの場所 kinds/);
      await tab('プレビュー').focus();
      await page.keyboard.press('Enter');
      await expect.poll(chosen, WAIT).toEqual(['true', 'false']);
      await expect.poll(() => pane.innerText(), WAIT).not.toContain('ファイルの場所');
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-26 ${engine}: 再読み込みの後も、開いていたタブ・選んでいたタブ・それぞれの場所(フォルダー・検索・ごみ箱)に戻る`,
    async () => {
      const page = await open();
      await openFolder(page, 'docs/sub');
      const addTab = async (): Promise<void> => {
        const count = await placeTabsOf(page).count();
        await buttonOf(page, '新しいタブ').click();
        await expect.poll(() => placeTabsOf(page).count(), WAIT).toBe(count + 1);
        await expectPlace(page, '');
      };
      await addTab();
      await nameOf(page, 'kinds').dblclick();
      await expectPlace(page, 'kinds');
      await addTab();
      await searchFieldOf(page).fill('nosuchword');
      await page.keyboard.press('Enter');
      await addTab();
      await buttonOf(page, 'ごみ箱').click();
      await placeTabsOf(page).nth(1).click();
      const names = ['sub', 'kinds', '「nosuchword」の検索結果', 'ごみ箱'];
      await expect.poll(() => tabNames(page), WAIT).toEqual(names);

      await page.reload();
      await expect.poll(() => tabNames(page), WAIT).toEqual(names);
      expect(await placeTabsOf(page).evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('aria-selected')))).toEqual(['false', 'true', 'false', 'false']);
      await expectPlace(page, 'kinds');
      await expectItems(page, ['a.txt', 'b.txt', 'c.md', 'd.bin', 'sub'].map((name) => `kinds/${name}`));
      await placeTabsOf(page).nth(0).click();
      await expectPlace(page, 'docs/sub');
      await expectItems(page, ['docs/sub/deep']);
      await placeTabsOf(page).nth(2).click();
      await expect.poll(() => page.getByText('「nosuchword」は見つかりませんでした').filter({ visible: true }).count(), WAIT).toBeGreaterThan(0);
      await placeTabsOf(page).nth(3).click();
      await expect.poll(() => page.getByText('ごみ箱は空です').isVisible(), WAIT).toBe(true);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-26 ${engine}: 再読み込みの前に無くなった場所のタブは、選んでいたものも、選んでいなかったものも「書類」を開き、ほかのタブは元の場所に戻る`,
    async () => {
      const own = await site.start({ 'gone/deep/a.txt': 'a', 'gone/b.txt': 'b', 'kept/c.txt': 'c' });
      const page = await open(own);
      await openFolder(page, 'gone/deep');
      for (const folder of ['gone', 'kept']) {
        await buttonOf(page, '新しいタブ').click();
        await expectPlace(page, '');
        await nameOf(page, folder).dblclick();
        await expectPlace(page, folder);
      }
      await placeTabsOf(page).nth(0).click();
      await expectPlace(page, 'gone/deep');
      fs.rmSync(diskPath(own, 'gone'), { recursive: true, maxRetries: 10, retryDelay: 100 });

      await page.reload();
      await expect.poll(() => tabNames(page), WAIT).toEqual(['書類', '書類', 'kept']);
      for (const at of [0, 1]) {
        await placeTabsOf(page).nth(at).click();
        await expectPlace(page, '');
        await expectItems(page, ['kept']);
      }
      await placeTabsOf(page).nth(2).click();
      await expectPlace(page, 'kept');
      await expectItems(page, ['kept/c.txt']);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-30 ${engine}: 長い名前のタブは、短い名前のタブと同じ 1 行の高さで、収まらない分が「…」になり、いくつ開いても同じ`,
    async () => {
      const page = await open();
      const heightOf = async (at: number): Promise<number> => (await placeTabsOf(page).nth(at).boundingBox())?.height ?? 0;
      const short = await heightOf(0);
      await nameOf(page, LONG).dblclick();
      await expectPlace(page, LONG);
      for (let count = 2; count <= 7; count += 1) {
        await buttonOf(page, '新しいタブ').click();
        await expectPlace(page, '');
        await nameOf(page, LONG).dblclick();
        await expectPlace(page, LONG);
      }
      await expect.poll(() => placeTabsOf(page).count(), WAIT).toBe(7);
      for (let at = 0; at < 7; at += 1) {
        expect(Math.abs((await heightOf(at)) - short), `${at + 1} 番目のタブの高さ`).toBeLessThanOrEqual(1);
        const cut = await placeTabsOf(page).nth(at).evaluate((tab, name) => {
          const holders = [...tab.querySelectorAll('*')].filter((element) => element.textContent === name && element.children.length === 0 && getComputedStyle(element).visibility === 'visible');
          return holders.map((element) => {
            const style = getComputedStyle(element);
            const lines = new Set([...(() => { const range = document.createRange(); range.selectNodeContents(element); return range.getClientRects(); })()].map((rect) => Math.round(rect.top)));
            return { ellipsis: style.textOverflow === 'ellipsis' && style.overflowX !== 'visible', isCut: element.scrollWidth > element.clientWidth, lines: lines.size };
          });
        }, LONG);
        expect(cut, `${at + 1} 番目のタブ`).toEqual([{ ellipsis: true, isCut: true, lines: 1 }]);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-31 ${engine}: 2 つ以上の項目を選ぶと、プレビューでも詳細でも、右の領域に、選んだ数とファイルの大きさの合計が出る`,
    async () => {
      const page = await open();
      await openFolder(page, 'sizes');
      const pane = previewOf(page).or(detailsOf(page));
      for (const name of ['プレビュー', '詳細']) {
        await pane.getByRole('tab', { name, exact: true }).click();
        await selectItems(page, ['sizes/big.txt', 'sizes/small.md']);
        // 3000 + 1096 = 4096 bytes
        await expect.poll(async () => squeeze(await pane.innerText()), { ...WAIT, message: name }).toMatch(/2 個の項目を選択.*(?:4(?:\.0)? KB|4,?096 バイト)/);
        // The size of a folder is not one of a file
        await selectItems(page, ['sizes/big.txt', 'sizes/small.md', 'sizes/sub']);
        await expect.poll(async () => squeeze(await pane.innerText()), { ...WAIT, message: name }).toMatch(/3 個の項目を選択.*(?:4(?:\.0)? KB|4,?096 バイト)/);
      }
      await selectItems(page, ['sizes/big.txt']);
      await expect.poll(() => pane.innerText(), WAIT).not.toContain('個の項目を選択');
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-32 ${engine}: 暗い色の表示の間、画面の中の動かせる領域のどれでも、スクロールバーの色の設定が暗い色になり、明るい表示では明るい色に戻る`,
    async () => {
      const page = await open();
      await openFolder(page, 'many');
      await nameOf(page, Object.keys(MANY)[0] ?? '').dblclick();
      await page.getByRole('dialog').waitFor();
      /** For each area that scrolls: the computed color-scheme, and whether the browser takes it as dark (the color of `Canvas` follows the scheme that is in use) */
      const schemes = (): Promise<Array<{ area: string; scheme: string; isDark: boolean }>> =>
        page.evaluate(() =>
          [document.documentElement, ...document.querySelectorAll('*')]
            .filter((element, index) => index === 0 || (/auto|scroll/.test(getComputedStyle(element).overflowY) && element.getClientRects().length > 0))
            .map((element) => {
              const probe = document.createElement('span');
              probe.style.setProperty('background-color', 'Canvas');
              element.append(probe);
              const [red = 255] = (/\d+/.exec(getComputedStyle(probe).backgroundColor) ?? []).map(Number);
              probe.remove();
              return { area: `${element.tagName} ${element.className}`.slice(0, 60), scheme: getComputedStyle(element).colorScheme, isDark: red < 128 };
            }),
        );

      await page.emulateMedia({ colorScheme: 'dark' });
      await expect.poll(async () => (await schemes()).filter(({ scheme, isDark }) => !/dark/.test(scheme) || !isDark), WAIT).toEqual([]);
      expect((await schemes()).length).toBeGreaterThanOrEqual(4);
      await page.emulateMedia({ colorScheme: 'light' });
      await expect.poll(async () => (await schemes()).filter(({ isDark }) => isDark), WAIT).toEqual([]);
    },
    TEST_TIMEOUT,
  );
});
