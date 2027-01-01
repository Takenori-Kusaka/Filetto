// 起動した直後で、文書を読み込む準備をしている間の検索の知らせを、chromium・firefox・webkit のそれぞれで確かめる(DF-001)。
// 準備の間は短く、いつ終わるかが決まらないので、検索の応答だけを差し替える。
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BROWSERS, SETUP_TIMEOUT, TEST_TIMEOUT, WAIT, closePage, openPage, openSite, searchFieldOf, squeeze } from './explorer-harness.js';
import type { Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

const PREPARING = '文書を読み込む準備をしています。少し待ってから、もう一度検索してください';
const HIT = {
  text: 'word in the text',
  score: 1,
  revision: 'r1',
  files: [{ id: 'id-a', name: 'a.txt', path: 'a.txt' }],
  location: { status: 'unknown' },
  notes: [],
};

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  stack = await site.start({ 'a.txt': 'a' });
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

/** The next searches are answered with this */
async function answerSearches(page: Page, preparing: boolean, hits: readonly object[]): Promise<void> {
  await page.unrouteAll();
  await page.route(/\/api\/search\?/, (route) => route.fulfill({ json: { mode: 'text-only', preparing, pending: 0, failed: 0, unprocessed: [], hits } }));
}

async function searchFor(page: Page, word: string): Promise<void> {
  await searchFieldOf(page).fill(word);
  await page.keyboard.press('Enter');
}

async function expectNotice(page: Page, text: string): Promise<void> {
  await expect.poll(async () => (await page.getByRole('status').allInnerTexts()).map(squeeze).filter((found) => found !== ''), WAIT).toEqual([text]);
}

describe.each(BROWSERS)('準備の間の検索の知らせ × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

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
    `DF-001 ${engine}: 準備の間に候補が 0 件なら、見つからないとは言わず、準備をしていると知らせる。候補が在れば件数を、準備の後の 0 件は見つからないことを知らせる`,
    async () => {
      session = await openPage(browser, stack);
      const { page } = session;

      await answerSearches(page, true, []);
      await searchFor(page, 'first');
      await expectNotice(page, PREPARING);
      expect(await page.getByText('見つかりませんでした').filter({ visible: true }).count()).toBe(0);

      await answerSearches(page, true, [HIT]);
      await searchFor(page, 'second');
      await expectNotice(page, '1 つの文書、1 か所');

      await answerSearches(page, false, []);
      await searchFor(page, 'third');
      await expectNotice(page, '「third」は見つかりませんでした');
    },
    TEST_TIMEOUT,
  );
});
