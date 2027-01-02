// 検索の結果の箇所を、窓の全体を使うプレビューで開くこと(F-007 基準 35)を、実際のサーバーにつないで、
// chromium・firefox・webkit のそれぞれで確かめる。
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { IngestionParts } from '../../src/ingest/index.js';
import {
  BROWSERS,
  QUIET_MS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  closePage,
  extractionOf,
  middleOf,
  openPage,
  openSite,
  pdf,
  png,
  searchFieldOf,
  squeeze,
  untilSearchable,
} from './explorer-harness.js';
import type { Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

type Box = readonly [left: number, top: number, right: number, bottom: number];
type Color = readonly [number, number, number];

const [RED, BLUE, MAGENTA]: [Color, Color, Color] = [[255, 0, 0], [0, 0, 255], [255, 0, 255]];
const FILES = {
  'docs/paper.pdf': pdf(['1 0 0', '0 0 1', '0 1 0']),
  'docs/photo.png': png(300, 1200, [0, 0, 255]),
  'docs/letter.docx': 'letterword of the letter',
  'docs/note.txt': 'noteword of the note',
};
/** Near the lower edge: a page that is shown from its top does not have to show it */
const PDF_BOX = [40, 10, 140, 30] as const;
const PNG_BOX = [60, 1100, 240, 1160] as const;

/** The place of the PDF is on its second page; the image has one place */
const PARTS: IngestionParts = {
  openExtractor: () => ({
    versions: { extractor: 'fake 1' },
    extract: async ({ name, content }) => {
      const ok = (segment: { text: string; position: object }): ReturnType<typeof extractionOf> => ({ status: 'ok', segments: [segment as never], usedOcr: false, durationMs: 1 });
      if (name === 'paper.pdf') return ok({ text: 'paperword', position: { kind: 'page-box', page: 2, box: [...PDF_BOX] } });
      const [x0, y0, x1, y1] = PNG_BOX;
      if (name === 'photo.png') return ok({ text: 'photoword', position: { kind: 'image-quad', points: [x0, y0, x1, y0, x1, y1, x0, y1] } });
      return extractionOf(name, content);
    },
    close: async () => undefined,
  }),
};

interface Doc {
  readonly what: string;
  readonly name: string;
  readonly word: string;
  /** What is drawn in the dialog; a text has none */
  readonly color?: Color;
  /** Where the frame is on the original, whose origin is at the upper left, and the size of the original */
  readonly frame?: { readonly box: Box; readonly size: readonly [number, number] };
}
const PAPER: Doc = { what: 'PDF の 2 ページ目', name: 'paper.pdf', word: 'paperword', color: BLUE, frame: { box: [PDF_BOX[0], 300 - PDF_BOX[3], PDF_BOX[2], 300 - PDF_BOX[1]], size: [200, 300] } };
const PHOTO: Doc = { what: '画像', name: 'photo.png', word: 'photoword', color: BLUE, frame: { box: PNG_BOX, size: [300, 1200] } };
const DOCS: readonly Doc[] = [PAPER, PHOTO, { what: 'Office の文書', name: 'letter.docx', word: 'letterword', color: MAGENTA }, { what: 'テキスト', name: 'note.txt', word: 'noteword' }];

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  stack = await site.start(FILES, { FILETTO_SOFFICE_PATH: process.execPath }, PARTS);
  // The server hands out a conversion that it has kept, so the test does not need LibreOffice
  const kept = path.join(path.dirname(stack.sourceDir), 'derived', 'previews', `${createHash('sha256').update(FILES['docs/letter.docx']).digest('hex')}.pdf`);
  fs.writeFileSync(kept, pdf(['1 0 1']));
  for (const { word } of DOCS) await untilSearchable(stack, word, 1);
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

const fullOf = (page: Page): Locator => page.getByRole('dialog');
const resultsOf = (page: Page): Locator => page.getByRole('list', { name: '見つかった箇所', exact: true });
const placeOf = (page: Page): Locator => resultsOf(page).locator('.place').getByRole('button');
const regionOf = (page: Page): Locator => page.getByRole('region', { name: '該当箇所', exact: true });
const framesOf = (area: Locator): Locator => area.locator('svg polygon.mark-area');

/** '' while the only frame is at its place on the page (and, if asked, wholly seen); otherwise what is wrong */
async function frameTroubleOf(full: Locator, { box, size }: NonNullable<Doc['frame']>, mustBeSeen: boolean): Promise<string> {
  const [frames, canvases] = [await framesOf(full).count(), await full.locator('canvas').count()];
  if (frames !== 1 || canvases !== 1) return `枠が ${frames} 個、canvas が ${canvases} 個`;
  return await full.evaluate(
    (dialog, { box: [left, top, right, bottom], size: [width], mustBeSeen: isSeenNeeded }) => {
      const [canvas, polygon] = [dialog.querySelector('canvas'), dialog.querySelector('svg polygon.mark-area')];
      if (canvas === null || polygon === null) return '枠か canvas が消えた';
      const [page, frame] = [canvas.getBoundingClientRect(), polygon.getBoundingClientRect()];
      const scale = page.width / width;
      const trouble: string[] = [];
      // How far each edge is outside of the place, in CSS pixels. The frame may surround the place with a small margin
      const outside = [page.left + left * scale - frame.left, page.top + top * scale - frame.top, frame.right - page.left - right * scale, frame.bottom - page.top - bottom * scale];
      if (Math.max(...outside) > 4 * scale + 3 || Math.min(...outside) < -scale - 3) trouble.push(`枠が場所とずれている: ${outside.map(Math.round).join(' / ')}(倍率 ${scale})`);
      if (isSeenNeeded) {
        const areas = [new DOMRect(0, 0, window.innerWidth, window.innerHeight)];
        for (let around = canvas.parentElement; around !== null; around = around.parentElement) {
          if (getComputedStyle(around).overflowY !== 'visible') areas.push(around.getBoundingClientRect());
        }
        const isInside = areas.every((area) => frame.top >= area.top - 2 && frame.bottom <= area.bottom + 2 && frame.left >= area.left - 2 && frame.right <= area.right + 2);
        if (!isInside) trouble.push(`枠が見える範囲の外: 縦 ${Math.round(frame.top)}〜${Math.round(frame.bottom)}、横 ${Math.round(frame.left)}〜${Math.round(frame.right)}`);
      }
      return trouble.join('、');
    },
    { box, size, mustBeSeen },
  );
}

async function expectFrame(page: Page, doc: Doc, mustBeSeen = true): Promise<void> {
  const { frame } = doc;
  if (frame === undefined) throw new Error('枠の無い文書');
  await expect.poll(() => frameTroubleOf(fullOf(page), frame, mustBeSeen), WAIT).toBe('');
}

/** The dialog has the whole window, the name of the file, and what is in the file */
async function expectFull(page: Page, doc: Doc): Promise<void> {
  await fullOf(page).waitFor();
  const size = page.viewportSize();
  await expect
    .poll(async () => {
      const box = await fullOf(page).boundingBox();
      return box === null || size === null ? null : [box.x, box.y, box.width - size.width, box.height - size.height].map((distance) => Math.abs(Math.round(distance)));
    }, WAIT)
    .toEqual([0, 0, 0, 0]);
  expect(await fullOf(page).innerText()).toContain(doc.name);
  if (doc.color === undefined) await expect.poll(async () => squeeze(await fullOf(page).innerText()), WAIT).toContain(FILES['docs/note.txt']);
  else await expect.poll(() => middleOf(fullOf(page)), WAIT).toEqual(doc.color);
}

/** The results are there, and the place is still the chosen one */
async function expectResults(page: Page, doc: Doc): Promise<void> {
  expect(await resultsOf(page).isVisible()).toBe(true);
  expect(await placeOf(page).count()).toBe(1);
  expect(await placeOf(page).innerText()).toContain(doc.word);
  expect(await placeOf(page).getAttribute('aria-pressed')).toBe('true');
  expect(await searchFieldOf(page).inputValue()).toBe(doc.word);
  expect(await regionOf(page).isVisible()).toBe(true);
  expect(await regionOf(page).getByRole('heading').first().innerText()).toContain(doc.name);
}

/** Chooses the place with one press, and waits until the region on the right shows it */
async function choosePlace(page: Page, doc: Doc): Promise<Locator> {
  await placeOf(page).click();
  const shown = regionOf(page).locator(doc.frame === undefined ? 'mark' : 'canvas').first();
  await shown.waitFor();
  return shown;
}

const ENTRIES: ReadonlyArray<{ how: string; enter: (page: Page, doc: Doc) => Promise<void> }> = [
  { how: '結果の文章のダブルクリック', enter: (page) => placeOf(page).dblclick() },
  // The drawing of the frame lies on the canvas and takes the press, as it does for a person
  { how: '右の該当箇所のダブルクリック', enter: async (page, doc) => await (await choosePlace(page, doc)).dblclick({ force: true }) },
  {
    how: '「大きく表示」',
    enter: async (page, doc) => {
      await choosePlace(page, doc);
      await regionOf(page).getByRole('button', { name: '大きく表示', exact: true }).click();
    },
  },
];

describe.each(BROWSERS)('検索の結果を大きく読む × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

  async function openResults(doc: Doc): Promise<Page> {
    session = await openPage(browser, stack);
    const { page } = session;
    await searchFieldOf(page).fill(doc.word);
    await page.keyboard.press('Enter');
    await expect.poll(() => placeOf(page).count(), WAIT).toBe(1);
    return page;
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

  describe.each(ENTRIES)('$how', ({ how, enter }) => {
    it.each(DOCS)(
      `F-007/AC-35 ${engine} × ${how}: $what が窓の全体で開き、場所が在れば枠が見え、Esc で、検索の結果と選んでいた箇所へ戻る`,
      async (doc) => {
        const page = await openResults(doc);
        await enter(page, doc);
        await expectFull(page, doc);
        if (doc.frame !== undefined) await expectFrame(page, doc);

        await page.keyboard.press('Escape');
        await expect.poll(() => fullOf(page).count(), WAIT).toBe(0);
        // One press closes only the dialog, and the region on the right does not follow a moment later
        await page.waitForTimeout(QUIET_MS);
        await expectResults(page, doc);
      },
      TEST_TIMEOUT,
    );
  });

  it(
    `F-007/AC-35 ${engine}: PDF は、前のページへ移ると枠が無く、該当箇所のページへ戻ると枠がまた出る`,
    async () => {
      const page = await openResults(PAPER);
      await placeOf(page).dblclick();
      await expectFull(page, PAPER);
      await expectFrame(page, PAPER);
      await fullOf(page).getByRole('button', { name: '前のページ', exact: true }).click();
      await expect.poll(() => middleOf(fullOf(page)), WAIT).toEqual(RED);
      await expect.poll(() => framesOf(fullOf(page)).count(), WAIT).toBe(0);
      await fullOf(page).getByRole('button', { name: '次のページ', exact: true }).click();
      await expect.poll(() => middleOf(fullOf(page)), WAIT).toEqual(BLUE);
      await expectFrame(page, PAPER);
    },
    TEST_TIMEOUT,
  );

  it.each([PAPER, PHOTO])(
    `F-007/AC-35 ${engine}: $what を拡大でき、枠は場所に重なったままになる`,
    async (doc) => {
      const page = await openResults(doc);
      await placeOf(page).dblclick();
      await expectFull(page, doc);
      await expectFrame(page, doc);
      const widthOf = async (): Promise<number> => (await fullOf(page).locator('canvas').boundingBox())?.width ?? 0;
      const before = await widthOf();
      await fullOf(page).getByRole('button', { name: '拡大', exact: true }).click();
      await expect.poll(widthOf, WAIT).toBeGreaterThan(before * 1.05);
      await expectFrame(page, doc, false);
    },
    TEST_TIMEOUT,
  );
});
