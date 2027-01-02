// 狭い所での見え方(F-007 基準 15・24、F-006 基準 25)を、実際のサーバーにつないで、chromium・firefox・webkit のそれぞれで確かめる。
// 長い文章の中の一致した言葉が結果の枠の中に見えることと、狭い窓でも列を広げられること。
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BROWSERS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  choose,
  closePage,
  detailsOf,
  expectItems,
  expectPlace,
  folderNameOf,
  itemsOf,
  nameOf,
  openFolder,
  openPage,
  openSite,
  previewOf,
  searchFieldOf,
  untilSearchable,
} from './explorer-harness.js';
import type { Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

const WORD = '契約保証金';
/** A part of the word is there again and again, and the word itself only after about 350 characters */
const LONG_TEXT = `${'契約の条件を確かめる、'.repeat(32)}${WORD}、${'その後の手続きを述べる、'.repeat(15)}`;
const FILES = {
  'docs/sub/c.txt': 'c',
  'docs/a.txt': 'a',
  'other/b.txt': 'b',
  'terms/long.txt': LONG_TEXT,
};
const NARROW = { width: 1144, height: 800 };
const COLUMNS = ['名前', '更新日時', '種類', 'サイズ'];
const TOLERANCE = 4;

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  // The whole text is one place
  stack = await site.start(FILES, { FILETTO_CHUNK_CHARACTERS: '2000', FILETTO_CHUNK_OVERLAP_CHARACTERS: '0' });
  await untilSearchable(stack, WORD, 1);
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

/** What is wrong with the word in the excerpt; '' while it is marked and inside of the box of the button */
async function wordTroubleOf(button: Locator, word: string): Promise<string> {
  return await button.evaluate((box, wanted) => {
    const at = (box.textContent ?? '').indexOf(wanted);
    if (at < 0) return `「${wanted}」が文章に無い`;
    const frame = box.getBoundingClientRect();
    const trouble: string[] = [];
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    let from = 0;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0;
      const [start, end] = [Math.max(at - from, 0), Math.min(at + wanted.length - from, length)];
      from += length;
      if (start >= end) continue;
      const part = (node.textContent ?? '').slice(start, end);
      if (node.parentElement?.closest('mark') == null) trouble.push(`「${part}」が強調されていない`);
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      const rects = [...range.getClientRects()];
      if (rects.length === 0) trouble.push(`「${part}」が描かれていない`);
      for (const { top, bottom, left, right } of rects) {
        if (top < frame.top - 1 || bottom > frame.bottom + 1 || left < frame.left - 1 || right > frame.right + 1) trouble.push(`「${part}」が枠の外: 縦 ${top}〜${bottom}(枠は ${frame.top}〜${frame.bottom})`);
      }
    }
    return trouble.join('、');
  }, word);
}

const headerOf = (page: Page, name: string): Locator => page.getByRole('columnheader', { name: new RegExp(`^${name}`) });
const widthsOf = async (page: Page): Promise<number[]> => await Promise.all(COLUMNS.map(async (name) => (await headerOf(page, name).boundingBox())?.width ?? 0));

/** The widths of the columns after they have stopped to change */
async function settledWidthsOf(page: Page): Promise<number[]> {
  let last = '';
  let same = 0;
  await expect
    .poll(
      async () => {
        const now = JSON.stringify(await widthsOf(page));
        same = now === last ? same + 1 : 0;
        last = now;
        return same;
      },
      { ...WAIT, interval: 100, message: '列の幅が落ち着く' },
    )
    .toBeGreaterThanOrEqual(4);
  return JSON.parse(last) as number[];
}

/** Waits until the widths are these, and stay so */
async function expectWidths(page: Page, expected: readonly number[], what: string): Promise<void> {
  const settled = await settledWidthsOf(page);
  const off = settled.map((width, index) => Math.abs(width - (expected[index] ?? 0)));
  expect(Math.max(...off), `${what}: 幅は ${settled.join(' / ')}、期待は ${expected.join(' / ')}`).toBeLessThanOrEqual(TOLERANCE);
}

/** Drags the right border of the column */
async function drag(page: Page, name: string, by: number): Promise<void> {
  const box = await headerOf(page, name).boundingBox();
  if (box === null) throw new Error('列の見出しが見えていません');
  const [x, y] = [box.x + box.width - 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + by, y, { steps: 8 });
  await page.mouse.up();
}

interface Sideways {
  /** How far the list can be moved sideways */
  readonly room: number;
  /** The columns that are not wholly inside of the area of the list */
  readonly outside: string[];
}
/** Moves the list sideways (to its start or to its end), and tells which columns are seen then */
async function sidewaysOf(page: Page, to: 'start' | 'end'): Promise<Sideways> {
  return await itemsOf(page).evaluate((grid, where) => {
    let area: Element | null = grid;
    while (area !== null && !/auto|scroll/.test(getComputedStyle(area).overflowX)) area = area.parentElement;
    if (area === null) throw new Error('一覧の領域が見つかりません');
    const room = area.scrollWidth - area.clientWidth;
    area.scrollLeft = where === 'start' ? 0 : room;
    const left = area.getBoundingClientRect().left + area.clientLeft;
    const right = left + area.clientWidth;
    const outside = [...grid.querySelectorAll('[role="columnheader"]')]
      .filter((header) => {
        const box = header.getBoundingClientRect();
        return box.width < 20 || box.left < left - 1 || box.right > right + 1;
      })
      .map((header) => (header.textContent ?? '').trim());
    return { room, outside };
  }, to);
}

describe.each(BROWSERS)('狭い所での見え方 × $engine', ({ engine, type }) => {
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
    await page.setViewportSize(NARROW);
  }, SETUP_TIMEOUT);
  afterEach(async () => {
    const opened = session;
    session = undefined;
    await closePage(opened);
  });

  /** Opens the folder in the details, with the area on the right, and returns the widths before any change */
  async function openDetails(): Promise<number[]> {
    await openFolder(page, 'docs');
    await choose(page, '表示', '詳細');
    await expect.poll(() => previewOf(page).or(detailsOf(page)).isVisible(), WAIT).toBe(true);
    return await settledWidthsOf(page);
  }

  it(
    `F-007/AC-15 ${engine}: 検索語の一部が手前に何度も在り、検索語が 300 字ほど後ろに初めて出る文章でも、結果の枠の中に、強調した検索語が見える`,
    async () => {
      await searchFieldOf(page).fill(WORD);
      await page.keyboard.press('Enter');
      const place = page.getByRole('list', { name: '見つかった箇所', exact: true }).locator('.place');
      await expect.poll(() => place.count(), WAIT).toBe(1);
      await expect.poll(() => wordTroubleOf(place.getByRole('button'), WORD), WAIT).toBe('');
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-24 ${engine}: 窓の幅が 1,144 画素で、右の領域を出した詳細の表示では、何も変えていない間、4 つの列が横に動かさずに見える`,
    async () => {
      await openDetails();
      expect(await page.getByRole('columnheader').count()).toBe(COLUMNS.length);
      expect(await sidewaysOf(page, 'start')).toEqual({ room: 0, outside: [] });
    },
    TEST_TIMEOUT,
  );

  it(
    `F-006/AC-25 F-007/AC-24 ${engine}: 窓の幅が 1,144 画素でも、名前の列の境を右へ動かすと、その分だけ広がってほかの列の幅は変わらず、横に動かして残りを見られ、左へ動かすと狭くなる`,
    async () => {
      const [name = 0, ...others] = await openDetails();
      await drag(page, '名前', 120);
      await expectWidths(page, [name + 120, ...others], '右へ 120 画素');

      const end = await sidewaysOf(page, 'end');
      expect(end.room, '横に動かせる幅').toBeGreaterThan(0);
      expect(end.outside, '右の端まで動かしたとき').not.toContain('サイズ');
      expect((await sidewaysOf(page, 'start')).outside, '左の端へ戻したとき').not.toContain('名前');

      await drag(page, '名前', -160);
      await expectWidths(page, [name - 40, ...others], '続けて左へ 160 画素');
    },
    TEST_TIMEOUT,
  );

  it(
    `F-006/AC-25 F-007/AC-24 ${engine}: 窓の幅が 1,144 画素のとき、広げた名前の列の幅は、ほかのフォルダーへ移って戻っても保たれる`,
    async () => {
      const [name = 0, ...others] = await openDetails();
      const widened = [name + 120, ...others];
      await drag(page, '名前', 120);
      await expectWidths(page, widened, '右へ 120 画素');

      await nameOf(page, 'docs/sub').dblclick();
      await expectItems(page, ['docs/sub/c.txt']);
      await expectWidths(page, widened, '中のフォルダー');
      await folderNameOf(page, 'other').click();
      await expectItems(page, ['other/b.txt']);
      await folderNameOf(page, 'docs').click();
      await expectPlace(page, 'docs');
      await expectItems(page, ['docs/a.txt', 'docs/sub']);
      await expectWidths(page, widened, '戻ったフォルダー');
    },
    TEST_TIMEOUT,
  );
});
