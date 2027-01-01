// ごみ箱の並びと複数の復元、「以前のバージョン」に出す版(F-007 基準 27・29)を、実際のサーバーにつないで、
// chromium・firefox・webkit のそれぞれで、画面とディスクの両方で確かめる。
import * as fs from 'node:fs';
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
  expectDisk,
  expectItems,
  folderNameOf,
  menuItemOf,
  nameOf,
  openFolder,
  openPage,
  openSite,
  pdf,
  place,
  selectItems,
  squeeze,
  untilSearchable,
} from './explorer-harness.js';
import type { Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

/** The contents that a file has had, in this order; the last one is the content of now */
const HISTORIES: Readonly<Record<string, readonly (string | Buffer)[]>> = {
  // The same size, so that only the content tells them apart
  'back.txt': ['content A', 'content B', 'content A'],
  'letter.docx': ['letter 1', 'letter 2'],
  'note.txt': ['the first', 'the second one', 'the third, of now'],
  'once.txt': ['never changed'],
  'paper.pdf': [pdf(['1 0 0']), pdf(['0 0 1'])],
};
const OLDER: Readonly<Record<string, readonly (string | Buffer)[]>> = {
  'back.txt': ['content B'],
  'letter.docx': ['letter 1'],
  'note.txt': ['the second one', 'the first'],
  'once.txt': [],
  'paper.pdf': [pdf(['1 0 0'])],
};
const STEPS = Math.max(...Object.values(HISTORIES).map((contents) => contents.length));

let site: Site;
let versions: Stack;

beforeAll(async () => {
  site = await openSite();
  // A converter that always fails, so that the result does not depend on whether this PC has LibreOffice
  versions = await site.start({ 'history/here.txt': 'here' }, { FILETTO_SOFFICE_PATH: process.execPath });
  for (let step = 0; step < STEPS; step += 1) {
    const now = Object.entries(HISTORIES).flatMap(([name, contents]) => contents.slice(step, step + 1).map((content) => [name, content] as const));
    for (const [name, content] of now) fs.writeFileSync(diskPath(versions, `history/${name}`), content);
    for (const [name] of now) {
      await vi.waitFor(
        async () => {
          const response = await fetch(`${versions.apiOrigin}/api/versions?path=${encodeURIComponent(`history/${name}`)}`);
          expect(response.status).toBe(200);
          expect(((await response.json()) as { versions: unknown[] }).versions, `${name} の ${step + 1} 番目の版`).toHaveLength(step + 1);
        },
        { timeout: 30_000, interval: 100 },
      );
    }
  }
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

const trashListOf = (page: Page): Locator => page.getByRole('list', { name: 'ごみ箱の項目', exact: true });
const trashItemOf = (page: Page, relative: string): Locator => trashListOf(page).locator(`[data-path=${JSON.stringify(relative)}]`);
const trashPathsOf = (page: Page): Promise<Array<string | null>> => trashListOf(page).locator('[data-path]').evaluateAll((items) => items.map((item) => item.getAttribute('data-path')));
const expectTrash = (page: Page, paths: readonly string[]): Promise<void> => expect.poll(() => trashPathsOf(page), WAIT).toEqual(paths);

describe.each(BROWSERS)('ごみ箱の複数の復元 × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;
  let stack: Stack;
  let page: Page;

  const FILES = { 'box/a.txt': 'a', 'box/b.txt': 'b', 'box/c.txt': 'c', 'box/stay.txt': 'stay', 'box/sub/d.txt': 'd' };
  const inBox = (folder: Readonly<Record<string, string>>): Record<string, string> => Object.fromEntries(Object.entries(folder).map(([name, content]) => [name.replace('box/', ''), content]));

  beforeAll(async () => {
    browser = await type.launch();
  }, SETUP_TIMEOUT);
  afterAll(async () => {
    await browser?.close();
  });
  /** Deletes the items one by one, in an order that is neither the one of the names nor its reverse, and opens the trash */
  beforeEach(async () => {
    stack = await site.start(FILES);
    // The items that are deleted have been read, as those of a person usually are
    await untilSearchable(stack, 'stay', 1);
    session = await openPage(browser, stack);
    page = session.page;
    await openFolder(page, 'box');
    for (const name of ['b.txt', 'sub', 'a.txt', 'c.txt']) {
      await selectItems(page, [`box/${name}`]);
      await commandOf(page, '削除').click();
      await expect.poll(() => fs.existsSync(diskPath(stack, `box/${name}`)), WAIT).toBe(false);
      await expect.poll(() => nameOf(page, `box/${name}`).count(), WAIT).toBe(0);
    }
    await buttonOf(page, 'ごみ箱').click();
    await expectTrash(page, ['box/c.txt', 'box/a.txt', 'box/sub', 'box/b.txt']);
  }, SETUP_TIMEOUT);
  afterEach(async () => {
    const opened = session;
    session = undefined;
    await closePage(opened);
  });

  it(
    `F-007/AC-27 ${engine}: ごみ箱は新しく削除した順に並び、選んだ複数の項目だけを、ボタンで元の場所へ戻せる`,
    async () => {
      const restore = buttonOf(page, '選んだ項目を復元');
      expect(await restore.isDisabled()).toBe(true);
      for (const name of ['box/a.txt', 'box/sub']) await page.getByRole('checkbox', { name: `${name} を選択`, exact: true }).check();
      await restore.click();

      await expectTrash(page, ['box/c.txt', 'box/b.txt']);
      await expectDisk(stack, 'box', inBox({ 'box/a.txt': 'a', 'box/stay.txt': 'stay', 'box/sub/d.txt': 'd' }));
      expect(await alertText(page)).toBe('');
      await folderNameOf(page, 'box').click();
      await expectItems(page, ['box/a.txt', 'box/stay.txt', 'box/sub']);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-27 ${engine}: 右クリックのメニューから、選んだ複数の項目を復元でき、選んでいない項目の右クリックは、その項目だけを復元する。メニューから全部を選べる`,
    async () => {
      // A click on the row selects it too
      for (const name of ['box/a.txt', 'box/b.txt']) await trashItemOf(page, name).getByText(name.replace('box/', ''), { exact: true }).click();
      await trashItemOf(page, 'box/b.txt').click({ button: 'right' });
      await menuItemOf(page, '復元').click();
      await expectTrash(page, ['box/c.txt', 'box/sub']);
      await expectDisk(stack, 'box', { 'a.txt': 'a', 'b.txt': 'b', 'stay.txt': 'stay' });

      await page.getByRole('checkbox', { name: 'box/c.txt を選択', exact: true }).check();
      await trashItemOf(page, 'box/sub').click({ button: 'right' });
      await menuItemOf(page, '復元').click();
      await expectTrash(page, ['box/c.txt']);
      await expectDisk(stack, 'box', { 'a.txt': 'a', 'b.txt': 'b', 'stay.txt': 'stay', 'sub/d.txt': 'd' });

      await trashItemOf(page, 'box/c.txt').click({ button: 'right' });
      await menuItemOf(page, 'すべて選択').click();
      await buttonOf(page, '選んだ項目を復元').click();
      await expect.poll(() => page.getByText('ごみ箱は空です').isVisible(), WAIT).toBe(true);
      await expectDisk(stack, 'box', inBox(FILES));
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-27 ${engine}: 「すべて選択」で全部を選んで復元でき、元の場所に同じ名前が在るものだけが残って、その名前が知らされる`,
    async () => {
      place(stack, 'box', { 'a.txt': 'another a' });
      await page.getByRole('checkbox', { name: 'すべて選択', exact: true }).check();
      for (const name of await trashPathsOf(page)) expect(await page.getByRole('checkbox', { name: `${name} を選択`, exact: true }).isChecked(), String(name)).toBe(true);
      await buttonOf(page, '選んだ項目を復元').click();

      await expectTrash(page, ['box/a.txt']);
      await expectDisk(stack, 'box', { 'a.txt': 'another a', 'b.txt': 'b', 'c.txt': 'c', 'stay.txt': 'stay', 'sub/d.txt': 'd' });
      await expect.poll(() => alertText(page), WAIT).toContain('box/a.txt');
      expect(await alertText(page)).not.toMatch(/b\.txt|c\.txt|sub/);
    },
    TEST_TIMEOUT,
  );
});

describe.each(BROWSERS)('以前のバージョン × $engine', ({ engine, type }) => {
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
    `F-007/AC-29 ${engine}: 「以前のバージョン」に、いまの内容と異なるバージョンだけが出る。前の内容へ戻したファイル・大きさの同じ内容・PDF・変換できない Office の文書・1 回も変えていないファイルでも`,
    async () => {
      session = await openPage(browser, versions);
      const { page } = session;
      await openFolder(page, 'history');
      await choose(page, '表示', '詳細ウィンドウ');
      const details = detailsOf(page);
      for (const [name, older] of Object.entries(OLDER)) {
        await selectItems(page, [`history/${name}`]);
        await expect.poll(async () => squeeze(await details.innerText()), WAIT).toContain(name);
        const links = (): Promise<string[]> => details.getByRole('link').evaluateAll((all) => (all as HTMLAnchorElement[]).map((link) => link.href).filter((href) => href.includes('/api/versions/')));
        await expect.poll(async () => (await links()).length, { ...WAIT, message: name }).toBe(older.length);
        if (older.length === 0) await expect.poll(async () => squeeze(await details.innerText()), WAIT).toContain('以前のバージョンはありません');
        const contents = await Promise.all((await links()).map(async (href) => Buffer.from(await (await fetch(href)).arrayBuffer()).toString('latin1')));
        expect(contents, name).toEqual(older.map((content) => Buffer.from(content).toString('latin1')));
      }
    },
    TEST_TIMEOUT,
  );
});
