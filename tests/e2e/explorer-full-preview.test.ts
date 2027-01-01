// 窓の全体を使うプレビューと、縮小表示を待つ間のアイコン(F-007 基準 20・21・28)を、実際のサーバーにつないで、
// chromium・firefox・webkit のそれぞれで確かめる。
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BROWSERS,
  QUIET_MS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  choose,
  closePage,
  expectItems,
  expectPlace,
  expectSelected,
  itemOf,
  middleOf,
  nameOf,
  openFolder,
  openPage,
  openSite,
  pdf,
  png,
  selectItems,
  squeeze,
  untilSearchable,
} from './explorer-harness.js';
import type { Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

const FILES = {
  'view/a.txt': 'viewword of the first text',
  'view/b.txt': 'viewword of the second text',
  'view/letter.docx': 'the letter',
  'view/paper.pdf': pdf(['1 0 0', '0 0 1']),
  'view/photo.png': png(1200, 800, [0, 0, 255]),
  'view/small.png': png(60, 40, [0, 255, 0]),
  'view/sub/c.txt': 'c',
};
const VIEW = ['a.txt', 'b.txt', 'letter.docx', 'paper.pdf', 'photo.png', 'small.png', 'sub'].map((name) => `view/${name}`);

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  stack = await site.start(FILES, { FILETTO_SOFFICE_PATH: process.execPath });
  // The server hands out a conversion that it has kept, so the test does not need LibreOffice
  const kept = path.join(path.dirname(stack.sourceDir), 'derived', 'previews', `${createHash('sha256').update(FILES['view/letter.docx']).digest('hex')}.pdf`);
  fs.writeFileSync(kept, pdf(['1 0 1']));
  await untilSearchable(stack, 'viewword', 2);
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

const fullOf = (page: Page): Locator => page.getByRole('dialog');

describe.each(BROWSERS)('窓の全体のプレビュー × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

  async function open(): Promise<Page> {
    session = await openPage(browser, stack);
    await openFolder(session.page, 'view');
    return session.page;
  }
  async function expectFull(page: Page, name: string): Promise<void> {
    await fullOf(page).waitFor();
    const size = page.viewportSize();
    await expect
      .poll(async () => {
        const box = await fullOf(page).boundingBox();
        return box === null || size === null ? null : [box.x, box.y, box.width - size.width, box.height - size.height].map((distance) => Math.abs(Math.round(distance)));
      }, WAIT)
      .toEqual([0, 0, 0, 0]);
    expect(await fullOf(page).innerText()).toContain(name);
  }
  async function leave(page: Page): Promise<void> {
    await page.keyboard.press('Escape');
    await expect.poll(() => fullOf(page).count(), WAIT).toBe(0);
    await expectPlace(page, 'view');
    await expectItems(page, VIEW);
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

  it.each(['詳細', '一覧', '大アイコン'])(
    `F-007/AC-20 ${engine} × %s: ダブルクリックと Enter で、窓の全体にファイルの中身が出て、Esc で元の一覧と選択へ戻り、キーの操作を続けられる`,
    async (display) => {
      const page = await open();
      await choose(page, '表示', display);
      await nameOf(page, 'view/a.txt').dblclick();
      await expectFull(page, 'a.txt');
      await expect.poll(async () => squeeze(await fullOf(page).innerText()), WAIT).toContain(FILES['view/a.txt']);
      await leave(page);
      await expectSelected(page, ['view/a.txt']);

      await selectItems(page, ['view/paper.pdf']);
      await page.keyboard.press('Enter');
      await expectFull(page, 'paper.pdf');
      await expect.poll(() => middleOf(fullOf(page)), WAIT).toEqual([255, 0, 0]);
      await leave(page);
      await expectSelected(page, ['view/paper.pdf']);

      await page.keyboard.press('Home');
      await expectSelected(page, ['view/sub']);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-20 ${engine}: 複数を選んで Enter で開いたときも、Esc で、その選択のまま一覧へ戻る`,
    async () => {
      const page = await open();
      await selectItems(page, ['view/a.txt', 'view/b.txt']);
      await page.keyboard.press('Enter');
      await expectFull(page, 'b.txt');
      await leave(page);
      await expectSelected(page, ['view/a.txt', 'view/b.txt']);
    },
    TEST_TIMEOUT,
  );

  it.each(['拡大', '縮小'])(
    `F-007/AC-20 ${engine}: 「%s」を端まで押した後も、Esc で元の一覧と選択へ戻る`,
    async (label) => {
      const page = await open();
      await nameOf(page, 'view/photo.png').dblclick();
      await expectFull(page, 'photo.png');
      const button = fullOf(page).getByRole('button', { name: label, exact: true });
      await button.waitFor();
      while (await button.isEnabled()) await button.click();
      // A person presses the key after seeing the result; a browser may move the focus off a disabled button by then
      await page.waitForTimeout(QUIET_MS);
      await leave(page);
      await expectSelected(page, ['view/photo.png']);
    },
    TEST_TIMEOUT,
  );

  it.each([
    { what: 'PDF', name: 'paper.pdf', color: [255, 0, 0] },
    { what: 'Office の文書', name: 'letter.docx', color: [255, 0, 255] },
    { what: '画像', name: 'photo.png', color: [0, 0, 255] },
    { what: '小さい画像', name: 'small.png', color: [0, 255, 0] },
  ])(
    `F-007/AC-21 ${engine}: $what($name)を、50% から 400% まで拡大・縮小でき、拡大しても端まで見られる`,
    async ({ name, color }) => {
      const page = await open();
      await nameOf(page, `view/${name}`).dblclick();
      await expectFull(page, name);
      const full = fullOf(page);
      await expect.poll(() => middleOf(full), WAIT).toEqual(color);
      const widthOf = async (): Promise<number> => (await full.locator('canvas').boundingBox())?.width ?? 0;
      const percent = async (): Promise<number> => Number(/(\d+)\s*%/.exec(await full.innerText())?.[1]);
      await expect.poll(percent, WAIT).toBe(100);
      const whole = await widthOf();
      expect(whole).toBeGreaterThan(0);

      const seen = new Map<number, number>([[100, whole]]);
      for (const label of ['縮小', '拡大']) {
        const button = full.getByRole('button', { name: label, exact: true });
        for (let presses = 0; presses < 30 && (await button.isEnabled()); presses += 1) {
          await button.click();
          // The size follows the percentage a moment later, and the two are not measured at once
          const zoom = await percent();
          await expect.poll(async () => Math.abs((await widthOf()) / whole / (zoom / 100) - 1), { ...WAIT, message: `${zoom}%` }).toBeLessThan(0.03);
          seen.set(zoom, await widthOf());
        }
        expect(await button.isEnabled(), `${label}の終わり`).toBe(false);
      }
      expect([Math.min(...seen.keys()), Math.max(...seen.keys())]).toEqual([50, 400]);
      for (const [zoom, width] of seen) expect(Math.abs(width / whole / (zoom / 100) - 1), `${zoom}%`).toBeLessThan(0.03);

      const edges = await full.locator('canvas').evaluate((canvas) => {
        let holder = canvas.parentElement;
        while (holder !== null && !/auto|scroll/.test(getComputedStyle(holder).overflowX)) holder = holder.parentElement;
        if (holder === null) return null;
        const at = (left: number, top: number): number[] => {
          holder.scrollTo(left, top);
          const [inner, outer] = [canvas.getBoundingClientRect(), holder.getBoundingClientRect()];
          return left === 0 ? [inner.left - outer.left, inner.top - outer.top] : [outer.right - inner.right, outer.bottom - inner.bottom];
        };
        return [...at(0, 0), ...at(1e6, 1e6)];
      });
      for (const edge of edges ?? [-Infinity]) expect(edge, `端までの距離 ${JSON.stringify(edges)}`).toBeGreaterThanOrEqual(-2);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-28 ${engine}: 縮小表示ができるまでの間、大アイコンに、ファイルの種類のアイコンが出て、できると縮小表示に替わる`,
    async () => {
      session = await openPage(browser, stack);
      const { page } = session;
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let held = 0;
      await page.route(/\/thumbnail/, async (route) => {
        held += 1;
        await released;
        await route.continue().catch(() => undefined);
      });
      try {
        await openFolder(page, 'view');
        await choose(page, '表示', '大アイコン');
        const pictures = ['view/letter.docx', 'view/paper.pdf', 'view/photo.png'];
        await expect.poll(() => held, WAIT).toBeGreaterThanOrEqual(pictures.length);
        const iconOf = (relative: string): Locator => itemOf(page, relative).locator('.file-icon');
        for (const relative of pictures) {
          expect(await iconOf(relative).isVisible(), relative).toBe(true);
          expect((await iconOf(relative).boundingBox())?.width ?? 0, relative).toBeGreaterThan(30);
        }
        expect(await Promise.all(pictures.map((relative) => iconOf(relative).getAttribute('data-mark')))).toEqual(['W', 'PDF', null]);

        release();
        for (const relative of pictures) {
          await expect.poll(() => iconOf(relative).count(), { ...WAIT, message: relative }).toBe(0);
          const image = itemOf(page, relative).locator('img');
          expect(await image.evaluate((element) => [(element as HTMLImageElement).naturalWidth > 0, getComputedStyle(element).opacity]), relative).toEqual([true, '1']);
        }
      } finally {
        release();
      }
    },
    TEST_TIMEOUT,
  );
});
