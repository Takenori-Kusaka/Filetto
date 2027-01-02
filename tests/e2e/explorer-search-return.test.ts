// 検索し直したときの見える位置・誤りの後の「戻る」・同じ箇所の 2 回目の押下(F-006 基準 23、F-007 基準 15・23)を、
// 実際のサーバーにつないで、chromium・firefox・webkit のそれぞれで確かめる。
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BROWSERS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  alertText,
  buttonOf,
  closePage,
  expectItems,
  expectPlace,
  folderNameOf,
  middleOf,
  openPage,
  openSite,
  pdf,
  searchFieldOf,
  untilSearchable,
} from './explorer-harness.js';
import type { Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

/** As many documents per word as a search gives by default: they do not fit in the low window. The texts differ: files of the same content are one document */
const MANY = 10;
const LOW = { width: 1440, height: 600 };
const many = (folder: string, word: string): Record<string, string> =>
  Object.fromEntries(Array.from({ length: MANY }, (_, index) => [`${folder}/${String(index + 1).padStart(2, '0')}.txt`, `${word} in document ${index + 1}`]));
const FILES = {
  ...many('first', 'firstword'),
  ...many('second', 'secondword'),
  'docs/a.txt': 'a',
  'other/b.txt': 'b',
  'paper/paper.pdf': pdf(['1 0 0']),
};
const COUNT = `${MANY} つの文書、${MANY} か所`;
const MISSING = '書類/docs/nowhere';
const RED = [255, 0, 0];
const LOADING = '読み込んでいます';

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  stack = await site.start(FILES);
  await untilSearchable(stack, 'firstword', MANY);
  await untilSearchable(stack, 'secondword', MANY);
  await untilSearchable(stack, 'pdfword', 1);
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

const resultsOf = (page: Page): Locator => page.getByRole('list', { name: '見つかった箇所', exact: true });
const documentsOf = (page: Page): Locator => resultsOf(page).locator(':scope > li');
const regionOf = (page: Page): Locator => page.getByRole('region', { name: '該当箇所', exact: true });

/** How many of the elements are wholly seen: inside of the window, and of every area around them that cuts or scrolls */
const seenOf = (elements: Locator): Promise<number> =>
  elements.evaluateAll(
    (all) =>
      all.filter((element) => {
        const box = element.getBoundingClientRect();
        // A text that is only for screen readers is about one pixel large
        if (box.width < 5 || box.height < 5) return false;
        if (box.top < -1 || box.bottom > window.innerHeight + 1) return false;
        for (let around = element.parentElement; around !== null; around = around.parentElement) {
          if (getComputedStyle(around).overflowY === 'visible') continue;
          const frame = around.getBoundingClientRect();
          if (box.top < frame.top - 1 || box.bottom > frame.bottom + 1) return false;
        }
        return true;
      }).length,
  );

async function search(page: Page, words: string): Promise<void> {
  await searchFieldOf(page).fill(words);
  await page.keyboard.press('Enter');
}

/** Enters a place that does not exist, and waits for the message */
async function enterMissing(page: Page): Promise<void> {
  await page.keyboard.press('Alt+D');
  await page.getByRole('textbox', { name: 'アドレス', exact: true }).fill(MISSING);
  await page.keyboard.press('Enter');
  await expect.poll(() => alertText(page), WAIT).toMatch(/nowhere.*見つかりません/);
}

/** The page of the PDF is drawn and nothing is being read, in ten looks in a row: one look could see the state before the press took effect */
async function expectPageStays(page: Page, what: string): Promise<void> {
  const region = regionOf(page);
  let inRow = 0;
  await expect
    .poll(
      async () => {
        const color = await middleOf(region.filter({ visible: true }));
        const shown = await region.locator('canvas').filter({ visible: true }).count();
        const loading = await region.getByText(LOADING).filter({ visible: true }).count();
        const good = shown === 1 && loading === 0 && JSON.stringify(color) === JSON.stringify(RED);
        inRow = good ? inRow + 1 : 0;
        return good && inRow < 10 ? 'まだ 10 回続いていない' : { shown, loading, color };
      },
      { ...WAIT, interval: 100, message: what },
    )
    .toEqual({ shown: 1, loading: 0, color: RED });
}

describe.each(BROWSERS)('検索し直し・戻る・同じ箇所の押し直し × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;
  let page: Page;

  beforeAll(async () => {
    browser = await type.launch();
  }, SETUP_TIMEOUT);
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    session = await openPage(browser, stack);
    page = session.page;
  }, SETUP_TIMEOUT);
  afterEach(async () => {
    const opened = session;
    session = undefined;
    await closePage(opened);
  });

  it(
    `F-007/AC-15 ${engine}: 結果を下まで送った後に、言葉を変えて検索すると、新しい結果は、件数の文と先頭の結果から見える`,
    async () => {
      await page.setViewportSize(LOW);
      const count = page.getByText(COUNT);
      const documentsIn = (folder: string): Locator => documentsOf(page).filter({ hasText: `${folder}/` });

      await search(page, 'firstword');
      await expect.poll(() => documentsIn('first').count(), WAIT).toBe(MANY);
      await expect.poll(() => seenOf(documentsOf(page).first()), WAIT).toBe(1);
      const countsAtTop = await seenOf(count);
      expect(countsAtTop, '送る前に見える件数の文').toBeGreaterThan(0);

      await documentsOf(page).first().hover();
      await expect
        .poll(
          async () => {
            await page.mouse.wheel(0, 2000);
            return await seenOf(documentsOf(page).last());
          },
          { ...WAIT, message: '最後の結果まで送る' },
        )
        .toBe(1);
      expect(await seenOf(documentsOf(page).first()), '下まで送ると、先頭の結果は見えない').toBe(0);

      await search(page, 'secondword');
      await expect.poll(() => documentsIn('second').count(), WAIT).toBe(MANY);
      await expect.poll(() => seenOf(documentsOf(page).first()), { ...WAIT, message: '新しい先頭の結果' }).toBe(1);
      await expect.poll(() => seenOf(count), { ...WAIT, message: '新しい件数の文' }).toBe(countsAtTop);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-006/AC-23 F-007/AC-23 ${engine}: 無い場所の誤りの後に木で別のフォルダーを開くと、「戻る」1 回で誤りの前のフォルダーの一覧が出て、誤りの文は消え、「進む」で戻れる`,
    async () => {
      await folderNameOf(page, 'docs').click();
      await expectPlace(page, 'docs');
      await expectItems(page, ['docs/a.txt']);
      await enterMissing(page);
      await folderNameOf(page, 'other').click();
      await expectPlace(page, 'other');
      await expectItems(page, ['other/b.txt']);

      await buttonOf(page, '戻る').click();
      await expectItems(page, ['docs/a.txt']);
      await expectPlace(page, 'docs');
      await expect.poll(() => alertText(page), WAIT).toBe('');

      await buttonOf(page, '進む').click();
      await expectItems(page, ['other/b.txt']);
      await expectPlace(page, 'other');
      expect(await alertText(page)).toBe('');
    },
    TEST_TIMEOUT,
  );

  it(
    `F-006/AC-23 F-007/AC-23 ${engine}: 無い場所の誤りの後に木で同じフォルダーを開き直しても、「戻る」1 回で、その前に開いていた場所へ戻る`,
    async () => {
      await folderNameOf(page, 'other').click();
      await expectItems(page, ['other/b.txt']);
      await folderNameOf(page, 'docs').click();
      await expectItems(page, ['docs/a.txt']);
      await enterMissing(page);
      await folderNameOf(page, 'docs').click();
      await expect.poll(() => alertText(page), WAIT).toBe('');
      await expectPlace(page, 'docs');
      await expectItems(page, ['docs/a.txt']);

      await buttonOf(page, '戻る').click();
      await expectItems(page, ['other/b.txt']);
      await expectPlace(page, 'other');
      expect(await alertText(page)).toBe('');
    },
    TEST_TIMEOUT,
  );

  it.each([
    ['ページが出た後にもう一度', async (place: Locator) => await place.click()],
    [
      '2 回続けて素早く',
      // Two quick presses open the preview of the whole window (F-007 AC-35), which covers the page on the right
      async (place: Locator) => {
        const full = page.getByRole('dialog');
        await place.dblclick();
        await full.waitFor();
        await page.keyboard.press('Escape');
        await expect.poll(() => full.count(), WAIT).toBe(0);
      },
    ],
  ] as const)(
    `F-007/AC-15 ${engine}: PDF の同じ箇所を「%s」押しても、ページは出たままで、「読み込んでいます」が残らない`,
    async (_how, press) => {
      await search(page, 'pdfword');
      const place = resultsOf(page).locator('.place');
      await expect.poll(() => place.count(), WAIT).toBe(1);
      const button = place.getByRole('button');
      await press(button);
      await expectPageStays(page, '初めに押した後');
      await press(button);
      await expectPageStays(page, 'ページが出た後に押した後');
    },
    TEST_TIMEOUT,
  );
});
