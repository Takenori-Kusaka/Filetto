// 検索の結果の見せ方(F-007 基準 11 の画面の部分・12・15)を、実際のサーバーにつないで、chromium・firefox・webkit のそれぞれで確かめる。
// 埋め込みは偽の部品で、類似度の最高値を検索語の言葉で決める。
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { IngestionParts } from '../../src/ingest/index.js';
import { BROWSERS, SETUP_TIMEOUT, TEST_TIMEOUT, WAIT, closePage, openPage, openSite, searchFieldOf, squeeze, untilSearchable } from './explorer-harness.js';
import type { Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

const WEAK = 'ぴったりの文書は見つかりません。近い内容を表示しています';
const WORDS = '言葉が一致';
const MEANING = '近い内容';

/** A line and its line feed make one chunk, so each line is a place of its own */
const CHUNK = 40;
const line = (text: string): string => `${text} ${'-'.repeat(CHUNK - 2 - text.length)}`;
const LINES: Readonly<Record<string, readonly string[]>> = {
  'docs/two.txt': [line('apple pie at the top'), line('nothing of it here'), line('the last pie of apple')],
  'docs/one.txt': [line('an apple alone')],
  'docs/none.txt': [line('something else')],
};
const PLACES = Object.values(LINES).flat().length;

/** The word in the query decides the highest similarity. No document has these words */
const SIMILARITY: Readonly<Record<string, number>> = { farword: 0.29, lowestweak: 0.31, highestweak: 0.39, nearword: 0.41 };

const PARTS: IngestionParts = {
  openExtractor: () => ({
    versions: { extractor: 'fake lines 1' },
    extract: async ({ content }) => ({
      status: 'ok',
      segments: Buffer.from(content).toString('utf8').split('\n').map((text, index) => ({ text, position: { kind: 'ordinal', index } })),
      usedOcr: false,
      durationMs: 1,
    }),
    close: async () => undefined,
  }),
  ensureModelFiles: async () => ({ status: 'ready', directory: '.', downloaded: [] }),
  openEmbedder: () => ({
    dimensions: 2,
    versions: { model: 'fake 1' },
    embedPassages: async (texts) => texts.map(() => Float32Array.of(1, 0)),
    embedQuery: async (text) => Float32Array.of(Object.entries(SIMILARITY).find(([word]) => text.includes(word))?.[1] ?? 0.1, 0),
    close: async () => undefined,
  }),
};

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  stack = await site.start(Object.fromEntries(Object.entries(LINES).map(([name, lines]) => [name, lines.join('\n')])), { FILETTO_CHUNK_CHARACTERS: String(CHUNK), FILETTO_CHUNK_OVERLAP_CHARACTERS: '0' }, PARTS);
  // Every place has the same vector, so all of them are found
  await untilSearchable(stack, 'apple', PLACES);
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

const resultsOf = (page: Page): Locator => page.getByRole('list', { name: '見つかった箇所', exact: true });
const documentsOf = (page: Page): Locator => resultsOf(page).locator(':scope > li');
const documentOf = (page: Page, file: string): Locator => documentsOf(page).filter({ has: page.getByText(file, { exact: true }) });
const placeOf = (page: Page, file: string, text: string): Locator => documentOf(page, file).locator('.place').filter({ hasText: text });
const regionOf = (page: Page): Locator => page.getByRole('region', { name: '該当箇所', exact: true });
const visible = (page: Page, text: string): Promise<number> => page.getByText(text, { exact: true }).filter({ visible: true }).count();

async function searchFor(page: Page, words: string, notice: string): Promise<void> {
  await searchFieldOf(page).fill(words);
  await page.keyboard.press('Enter');
  await expect.poll(async () => squeeze((await page.getByRole('status').allInnerTexts()).join(' ')), WAIT).toBe(notice);
}

describe.each(BROWSERS)('検索の結果の見せ方 × $engine', ({ engine, type }) => {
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
    `F-007/AC-11 ${engine}: 言葉が一致する箇所が無く、類似度の最高値が 0.30 未満なら、結果を出さず、検索語を添えて見つからなかったと表示する`,
    async () => {
      await searchFor(page, 'apple farword', '「apple farword」は見つかりませんでした');

      expect(await page.getByText('「apple farword」は見つかりませんでした').filter({ visible: true }).count()).toBeGreaterThanOrEqual(1);
      expect(await documentsOf(page).count()).toBe(0);
      expect(await visible(page, WEAK)).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-12 ${engine}: 言葉が一致する箇所が無く、類似度の最高値が 0.30 以上 0.40 未満のときだけ、ぴったりの文書は無いと断って、近い内容を表示する`,
    async () => {
      const found = `${Object.keys(LINES).length} つの文書、${PLACES} か所`;
      for (const word of ['lowestweak', 'highestweak']) {
        await searchFor(page, `apple ${word}`, found);
        await expect.poll(() => visible(page, WEAK), WAIT).toBe(1);
        expect(await documentsOf(page).count()).toBe(Object.keys(LINES).length);
        expect(await resultsOf(page).getByText(MEANING, { exact: true }).count()).toBe(PLACES);
        expect(await resultsOf(page).getByText(WORDS, { exact: true }).count()).toBe(0);
      }
      // `nearword` is near enough, and for `apple pie` the words are there, although the similarity is low
      for (const words of ['apple nearword', 'apple pie']) {
        await searchFor(page, words, found);
        await expect.poll(() => visible(page, WEAK), WAIT).toBe(0);
        expect(await documentsOf(page).count()).toBe(Object.keys(LINES).length);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-15 ${engine}: 結果を文書ごとにまとめて「N つの文書、M か所」と表示し、一致の種類を箇所ごとに示し、一致した言葉を強調する`,
    async () => {
      await searchFor(page, 'apple pie', `3 つの文書、${PLACES} か所`);
      await expect.poll(() => documentsOf(page).count(), WAIT).toBe(3);
      expect(await page.getByText(`3 つの文書、${PLACES} か所`).filter({ visible: true }).count()).toBeGreaterThanOrEqual(1);

      for (const [file, lines] of Object.entries(LINES)) {
        expect(await documentOf(page, file).count(), file).toBe(1);
        expect(await documentOf(page, file).locator('.place').count(), file).toBe(lines.length);
        for (const text of lines) {
          const words = text.split(' ').filter((word) => word === 'apple' || word === 'pie');
          const place = placeOf(page, file, text);
          expect(await place.count(), text).toBe(1);
          expect([await place.getByText(WORDS, { exact: true }).count(), await place.getByText(MEANING, { exact: true }).count()], text).toEqual(words.length === 2 ? [1, 0] : [0, 1]);
          expect(await place.locator('mark').allInnerTexts(), text).toEqual(words);
        }
      }
      const mark = placeOf(page, 'docs/one.txt', 'an apple alone').locator('mark');
      const [inside, around] = await mark.evaluate((element) => [getComputedStyle(element).backgroundColor, getComputedStyle(element.parentElement as Element).backgroundColor]);
      expect(inside, '強調した言葉の背景').not.toBe(around);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-15 ${engine}: 箇所の枠の、種類の印・抜粋・場所の名前・四隅のどこを押しても、その箇所が開く`,
    async () => {
      await searchFor(page, 'apple pie', `3 つの文書、${PLACES} か所`);
      const text = (LINES['docs/two.txt'] as readonly string[])[2] as string;
      const place = placeOf(page, 'docs/two.txt', text);
      const { width, height } = (await place.boundingBox()) ?? { width: 0, height: 0 };
      const corner = (x: number, y: number) => (): Promise<void> => place.click({ position: { x, y } });
      const presses: ReadonlyArray<readonly [string, () => Promise<void>]> = [
        ['種類の印', () => place.getByText(WORDS, { exact: true }).click()],
        ['強調した言葉', () => place.locator('mark').first().click()],
        ['抜粋', () => place.getByRole('button').click()],
        ['場所の名前', () => place.getByText('3番目の段落', { exact: true }).click()],
        ['左上', corner(2, 2)],
        ['右上', corner(width - 2, 2)],
        ['左下', corner(2, height - 2)],
        ['右下', corner(width - 2, height - 2)],
      ];
      for (const [where, press] of presses) {
        await press();
        await expect.poll(async () => (await regionOf(page).locator('mark').allInnerTexts()).map(squeeze), { ...WAIT, message: where }).toEqual([squeeze(text)]);
        expect(await regionOf(page).getByRole('heading').innerText(), where).toBe('two.txt の3番目の段落');
        await page.keyboard.press('Escape');
        await expect.poll(() => regionOf(page).isVisible(), { ...WAIT, message: where }).toBe(false);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-15 ${engine}: 文書の枠の、アイコン・名前・四隅のどこを押しても、その文書の該当箇所が開く`,
    async () => {
      await searchFor(page, 'apple pie', `3 つの文書、${PLACES} か所`);
      const document = documentOf(page, 'docs/one.txt');
      const { width, height } = (await document.boundingBox()) ?? { width: 0, height: 0 };
      const corner = (x: number, y: number) => (): Promise<void> => document.click({ position: { x, y } });
      const presses: ReadonlyArray<readonly [string, () => Promise<void>]> = [
        ['名前', () => document.getByText('docs/one.txt', { exact: true }).click()],
        ['アイコン', () => document.locator('.file-icon').click()],
        ['左上', corner(2, 2)],
        ['右上', corner(width - 2, 2)],
        ['左下', corner(2, height - 3)],
        ['右下', corner(width - 2, height - 3)],
      ];
      for (const [where, press] of presses) {
        await press();
        await expect.poll(async () => (await regionOf(page).locator('mark').allInnerTexts()).map(squeeze), { ...WAIT, message: where }).toEqual([line('an apple alone')]);
        await page.keyboard.press('Escape');
        await expect.poll(() => regionOf(page).isVisible(), { ...WAIT, message: where }).toBe(false);
      }
    },
    TEST_TIMEOUT,
  );
});
