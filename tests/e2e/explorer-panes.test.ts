// エクスプローラー準拠の画面の、タブ・右クリックのメニュー・プレビュー・詳細・検索を、実物のサーバーにつないで
// chromium・firefox・webkit のそれぞれで確かめる(F-006 基準 18・20・23・26・31・32)。
import * as fs from 'node:fs';
import type { Browser, Locator, Page } from 'playwright';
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
  folderNameOf,
  itemsOf,
  menuItemOf,
  middleOf,
  nameFieldOf,
  nameOf,
  openFolder,
  openPage,
  openSite,
  pathsOf,
  pdf,
  place,
  placeTabsOf,
  png,
  previewOf,
  searchFieldOf,
  selectItems,
  squeeze,
  treeOf,
  untilSearchable,
} from './explorer-harness.js';
import type { Files, Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

const FILES = {
  'docs/a.txt': 'findword in the first file',
  'docs/b.txt': 'findword in the second file',
  'docs/c.md': 'something else',
  'docs/sub/d.txt': 'deep',
  'view/letter.docx': 'the text of the letter',
  'view/nothing.bin': 'no text',
  'view/paper.pdf': pdf(['1 0 0', '0 0 1']),
  'view/photo.png': png(60, 40, [0, 0, 255]),
  'view/plain.txt': '<b>plain</b> text',
};
const DOCS = ['docs/a.txt', 'docs/b.txt', 'docs/c.md', 'docs/sub'];

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  // A converter that always fails, so that the result does not depend on whether this PC has LibreOffice
  stack = await site.start(FILES, { FILETTO_SOFFICE_PATH: process.execPath });
  await untilSearchable(stack, 'findword', 2);
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

/** Runs in the page: keeps what is written to the clipboard of the PC */
function withClipboard(): void {
  const written: string[] = [];
  Object.defineProperty(window, 'written', { value: written });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => void written.push(text) } });
}

describe.each(BROWSERS)('エクスプローラーのタブ・メニュー・右の表示・検索 × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

  async function open(folder: string): Promise<Page> {
    session = await openPage(browser, stack, { init: withClipboard });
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
    `(F-006 基準 23・26) ${engine}: タブをボタンで開いて閉じられ、場所・履歴・選択・表示・並べ替えはタブごとに独立する`,
    async () => {
      const page = await open('docs');
      const tabs = placeTabsOf(page);
      const names = async (): Promise<string[]> => (await tabs.allInnerTexts()).map(squeeze);
      await expect.poll(names, WAIT).toEqual(['docs']);
      expect(await buttonOf(page, 'タブを閉じる').isDisabled()).toBe(true);
      await choose(page, '表示', '詳細');
      await choose(page, '並べ替え', '降順');
      await selectItems(page, ['docs/a.txt', 'docs/c.md']);
      const order = await pathsOf(page);

      await buttonOf(page, '新しいタブ').click();
      await expect.poll(() => tabs.count(), WAIT).toBe(2);
      await expect.poll(() => tabs.nth(1).getAttribute('aria-selected'), WAIT).toBe('true');
      expect(await tabs.nth(0).getAttribute('aria-selected')).toBe('false');
      expect(await buttonOf(page, '戻る').isDisabled()).toBe(true);
      await folderNameOf(page, 'view').click();
      await expectPlace(page, 'view');
      await choose(page, '表示', '一覧');
      await choose(page, '並べ替え', '昇順');
      await selectItems(page, ['view/plain.txt']);
      await expect.poll(names, WAIT).toEqual(['docs', 'view']);

      await tabs.nth(0).click();
      await expectPlace(page, 'docs');
      await expect.poll(() => pathsOf(page), WAIT).toEqual(order);
      await expectSelected(page, ['docs/a.txt', 'docs/c.md']);
      expect(await page.getByRole('grid', { name: '項目', exact: true }).count()).toBe(1);
      await buttonOf(page, '戻る').click();
      await expectPlace(page, '');

      await tabs.nth(1).click();
      await expectPlace(page, 'view');
      await expectSelected(page, ['view/plain.txt']);
      expect(await page.getByRole('listbox', { name: '項目', exact: true }).count()).toBe(1);

      await buttonOf(page, 'タブを閉じる').click();
      await expect.poll(names, WAIT).toEqual(['書類']);
      await expectPlace(page, '');
      expect(await buttonOf(page, 'タブを閉じる').isDisabled()).toBe(true);
    },
    TEST_TIMEOUT,
  );

  /** The items of the open menu */
  async function menuNames(page: Page): Promise<string> {
    await page.getByRole('menu').first().waitFor();
    return (await page.getByRole('menuitem').allInnerTexts()).map(squeeze).join('|');
  }
  const isEnabled = async (page: Page, name: string): Promise<boolean> => await menuItemOf(page, name).isEnabled();

  it(
    `(F-006 基準 31) ${engine}: ファイルの右クリックは、その項目だけを選び、行える操作を出す。選択の中の右クリックは、選択を保つ`,
    async () => {
      const page = await open('docs');
      await selectItems(page, ['docs/a.txt', 'docs/b.txt']);
      await nameOf(page, 'docs/b.txt').click({ button: 'right' });
      await menuNames(page);
      await expectSelected(page, ['docs/a.txt', 'docs/b.txt']);
      expect(await isEnabled(page, 'ダウンロード')).toBe(false);
      await page.keyboard.press('Escape');
      await expect.poll(() => page.getByRole('menu').count(), WAIT).toBe(0);

      await nameOf(page, 'docs/c.md').click({ button: 'right' });
      const names = await menuNames(page);
      await expectSelected(page, ['docs/c.md']);
      for (const name of ['開く', '切り取り', 'コピー', '名前の変更', '共有', '削除', 'ダウンロード', 'パスのコピー', 'プロパティ']) expect(names, name).toContain(name);
      expect(names).not.toContain('貼り付け');
      expect(names).not.toContain('新しいタブで開く');

      const [download] = await Promise.all([page.waitForEvent('download'), menuItemOf(page, 'ダウンロード').click()]);
      // The WebKit of Playwright on Windows does not read `filename*` of Content-Disposition, so it cannot tell the name
      if (engine !== 'webkit') expect(download.suggestedFilename()).toBe('c.md');
      expect(fs.readFileSync(await download.path(), 'utf8')).toBe(FILES['docs/c.md']);

      await nameOf(page, 'docs/c.md').click({ button: 'right' });
      await menuItemOf(page, 'パスのコピー').click();
      await expect.poll(async () => (await page.evaluate(() => (window as unknown as { written: string[] }).written)).join('\n').replaceAll('\\', '/'), WAIT).toContain('docs/c.md');
      await nameOf(page, 'docs/c.md').click({ button: 'right' });
      await menuItemOf(page, 'プロパティ').click();
      await expect.poll(async () => squeeze((await detailsOf(page).allInnerTexts()).join(' ')), WAIT).toContain('c.md');
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 31) ${engine}: フォルダーの右クリックで、新しいタブで開き、中へ貼り付け、名前の編集と削除ができる`,
    async () => {
      const { page, folder } = await openOwn('menu-folder', { 'a.txt': 'a', 'sub/b.txt': 'b', 'unwanted/c.txt': 'c' });
      await selectItems(page, [`${folder}/a.txt`]);
      await commandOf(page, 'コピー').click();
      await nameOf(page, `${folder}/sub`).click({ button: 'right' });
      await expectSelected(page, [`${folder}/sub`]);
      expect(await isEnabled(page, 'ダウンロード')).toBe(false);
      await menuItemOf(page, '貼り付け').click();
      await expectDisk(stack, folder, { 'a.txt': 'a', 'sub/a.txt': 'a', 'sub/b.txt': 'b', 'unwanted/c.txt': 'c' });
      await expectPlace(page, folder);

      await nameOf(page, `${folder}/unwanted`).click({ button: 'right' });
      await menuItemOf(page, '削除').click();
      await expectItems(page, [`${folder}/a.txt`, `${folder}/sub`]);
      await expectDisk(stack, folder, { 'a.txt': 'a', 'sub/a.txt': 'a', 'sub/b.txt': 'b' });

      await nameOf(page, `${folder}/sub`).click({ button: 'right' });
      await menuItemOf(page, '名前の変更').click();
      await expect.poll(() => nameFieldOf(page).inputValue(), WAIT).toBe('sub');
      await page.keyboard.press('Escape');

      await nameOf(page, `${folder}/sub`).click({ button: 'right' });
      await menuItemOf(page, '新しいタブで開く').click();
      await expect.poll(async () => (await placeTabsOf(page).allInnerTexts()).map(squeeze), WAIT).toEqual([folder, 'sub']);
      await placeTabsOf(page).nth(1).click();
      await expectItems(page, [`${folder}/sub/a.txt`, `${folder}/sub/b.txt`]);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 31) ${engine}: 余白の右クリックは、そのフォルダーに行える操作を出し、貼り付け・フォルダーの作成・元に戻すが働く`,
    async () => {
      const { page, folder } = await openOwn('menu-blank', { 'a.txt': 'a' });
      await clickBlank(page, 'right');
      const names = await menuNames(page);
      for (const name of ['新しいフォルダー', 'ファイルのアップロード', '貼り付け', '元に戻す', '最新の情報に更新', 'プロパティ']) expect(names, name).toContain(name);
      expect(names).not.toMatch(/名前の変更|削除|切り取り/);
      expect(await isEnabled(page, '貼り付け')).toBe(false);
      await page.keyboard.press('Escape');

      await selectItems(page, [`${folder}/a.txt`]);
      await commandOf(page, 'コピー').click();
      await clickBlank(page, 'right');
      await menuItemOf(page, '貼り付け').click();
      await expectItems(page, [`${folder}/a - コピー.txt`, `${folder}/a.txt`]);
      await expectDisk(stack, folder, { 'a - コピー.txt': 'a', 'a.txt': 'a' });
      await clickBlank(page, 'right');
      await menuItemOf(page, '元に戻す').click();
      await expectItems(page, [`${folder}/a.txt`]);
      await expectDisk(stack, folder, { 'a.txt': 'a' });

      await clickBlank(page, 'right');
      await menuItemOf(page, '新しいフォルダー').click();
      await nameFieldOf(page).fill('made');
      await page.keyboard.press('Enter');
      await expectItems(page, [`${folder}/a.txt`, `${folder}/made`]);
      await expectDisk(stack, folder, { 'a.txt': 'a', 'made/': '' });
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 23) ${engine}: PDF は 1 ページずつ、画像は全体が、プレビュー ウィンドウに描かれる`,
    async () => {
      const page = await open('view');
      const preview = previewOf(page);
      const shows = async (color: number[], pages: string): Promise<void> => {
        await expect.poll(() => middleOf(preview), WAIT).toEqual(color);
        await expect.poll(async () => squeeze(await preview.innerText()), WAIT).toContain(pages);
      };
      await selectItems(page, ['view/paper.pdf']);
      await shows([255, 0, 0], '1 / 2 ページ');
      expect(await preview.getByRole('img').count()).toBeGreaterThan(0);
      await preview.getByRole('button', { name: '次のページ', exact: true }).click();
      await shows([0, 0, 255], '2 / 2 ページ');
      await preview.getByRole('button', { name: '前のページ', exact: true }).click();
      await shows([255, 0, 0], '1 / 2 ページ');

      await selectItems(page, ['view/photo.png']);
      await expect.poll(() => middleOf(preview), WAIT).toEqual([0, 0, 255]);
      expect(await preview.innerText()).not.toContain('/ 2 ページ');
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 20) ${engine}: PDF に変換できない Office の文書は、読み取った文字を代わりに出し、文字の無いファイルはそのことを出す`,
    async () => {
      const page = await open('view');
      const text = async (): Promise<string> => squeeze(await previewOf(page).innerText());
      await selectItems(page, ['view/letter.docx']);
      await expect.poll(text, WAIT).toContain('the text of the letter');
      expect(await text()).toContain('文字だけを表示しています');
      expect(session?.calls.some((call) => /^GET \/api\/documents\/[^/]+\/pdf/.test(call)), '先に PDF を求める').toBe(true);
      expect(await previewOf(page).locator('canvas').filter({ visible: true }).count()).toBe(0);

      // The text is shown as it is, not as HTML
      await selectItems(page, ['view/plain.txt']);
      await expect.poll(text, WAIT).toContain('<b>plain</b> text');
      expect(await text()).toContain('文字だけを表示しています');

      await selectItems(page, ['view/nothing.bin']);
      await expect.poll(text, WAIT).not.toContain('plain');
      await expect.poll(async () => (await text()).replaceAll('nothing.bin', '').replaceAll('プレビュー', '').replaceAll('詳細', '').trim(), WAIT).not.toBe('');
      expect(await text()).not.toContain('文字だけを表示しています');
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 18・23) ${engine}: 詳細ウィンドウに、種類・サイズ・場所・更新日時と、以前のバージョンが出て、各版のリンクがその内容を返す`,
    async () => {
      const folder = `${engine}-versions`;
      const kept = async (): Promise<number> => {
        const response = await fetch(`${stack.apiOrigin}/api/versions?path=${encodeURIComponent(`${folder}/note.txt`)}`);
        return response.ok ? ((await response.json()) as { versions: unknown[] }).versions.length : 0;
      };
      place(stack, folder, { 'note.txt': 'the first content' });
      await expect.poll(kept, { timeout: 30_000 }).toBe(1);
      fs.writeFileSync(diskPath(stack, `${folder}/note.txt`), 'the second, longer content');
      await expect.poll(kept, { timeout: 30_000 }).toBe(2);
      fs.writeFileSync(diskPath(stack, `${folder}/note.txt`), 'the third content, which is the one of now');
      await expect.poll(kept, { timeout: 30_000 }).toBe(3);

      const page = await open(folder);
      await selectItems(page, [`${folder}/note.txt`]);
      await choose(page, '表示', '詳細ウィンドウ');
      await expect.poll(() => detailsOf(page).isVisible(), WAIT).toBe(true);
      expect(await previewOf(page).isVisible()).toBe(false);
      await expect.poll(async () => squeeze(await detailsOf(page).innerText()), WAIT).toContain('以前のバージョン');
      const text = squeeze(await detailsOf(page).innerText());
      for (const label of ['note.txt', '種類', 'サイズ', 'ファイルの場所', folder, '更新日時']) expect(text, label).toContain(label);

      const links = (): Promise<string[]> =>
        detailsOf(page)
          .getByRole('link')
          .evaluateAll((all) => (all as HTMLAnchorElement[]).map((link) => link.href).filter((href) => href.includes('/api/versions/')));
      await expect.poll(async () => (await links()).length, WAIT).toBe(2);
      const contents = await Promise.all((await links()).map(async (href) => (await fetch(href)).text()));
      expect(contents.sort()).toEqual(['the first content', 'the second, longer content']);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 32) ${engine}: 検索すると一覧の場所に結果が、選ぶと右に該当箇所が出て、「検索を閉じる」で元のフォルダーへ戻る`,
    async () => {
      const page = await open('docs');
      const calls = (pattern: RegExp): string[] => (session?.calls ?? []).filter((call) => pattern.test(call));
      const SEARCHES = /^GET \/api\/search\?/;
      const VIEWS = /^POST \/api\/documents\/[^/]+\/views$/;
      const place = await itemsOf(page).boundingBox();

      await searchFieldOf(page).fill('   ');
      await page.keyboard.press('Enter');
      await searchFieldOf(page).fill('findword');
      await page.waitForTimeout(QUIET_MS);
      expect(calls(SEARCHES)).toEqual([]);
      await expectItems(page, DOCS);
      await page.getByRole('search').getByRole('button', { name: '検索', exact: true }).click();

      const results = page.getByRole('list', { name: '見つかった箇所', exact: true });
      await expect.poll(async () => squeeze((await page.getByRole('status').allInnerTexts()).join(' ')), WAIT).toContain('2 つの文書、2 か所');
      const itemFor = (relative: string): Locator => results.getByRole('listitem').filter({ hasText: relative });
      expect([await itemFor('docs/a.txt').count(), await itemFor('docs/b.txt').count()]).toEqual([1, 1]);
      expect(await itemsOf(page).isVisible()).toBe(false);
      const [tree, list] = [await treeOf(page).boundingBox(), await results.boundingBox()];
      expect(list?.x ?? 0).toBeGreaterThanOrEqual((tree?.x ?? Infinity) + (tree?.width ?? 0) - 1);
      expect(Math.abs((list?.x ?? 0) - (place?.x ?? Infinity))).toBeLessThan(60);
      const region = page.getByRole('region', { name: '該当箇所', exact: true });
      expect(await region.isVisible()).toBe(false);
      expect(calls(VIEWS)).toEqual([]);

      const excerpt = itemFor('docs/b.txt').getByRole('button', { name: /findword in the second file/ });
      await excerpt.click();
      const heading = region.getByRole('heading').first();
      await expect.poll(() => region.locator('mark').allInnerTexts(), WAIT).toEqual(['findword in the second file']);
      expect(await heading.innerText()).toContain('b.txt');
      await expect.poll(() => heading.evaluate((element) => element === document.activeElement), WAIT).toBe(true);
      const [left, right] = [await results.boundingBox(), await region.boundingBox()];
      expect(right?.x ?? 0).toBeGreaterThanOrEqual((left?.x ?? Infinity) + (left?.width ?? 0) - 1);
      await expect.poll(() => calls(VIEWS).length, WAIT).toBe(1);

      await page.keyboard.press('Escape');
      await expect.poll(() => region.isVisible(), WAIT).toBe(false);
      await expect.poll(() => excerpt.evaluate((element) => element === document.activeElement), WAIT).toBe(true);
      expect(calls(SEARCHES)).toHaveLength(1);

      await buttonOf(page, '検索を閉じる').click();
      await expectItems(page, DOCS);
      await expectPlace(page, 'docs');
      expect(await results.count()).toBe(0);
      expect(await buttonOf(page, '検索を閉じる').count()).toBe(0);
    },
    TEST_TIMEOUT,
  );
});
