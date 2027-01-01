// エクスプローラー準拠の画面の、領域・木・アドレスバー・表示・並べ替え・絞り込みを、実物のサーバーにつないで
// chromium・firefox・webkit のそれぞれで確かめる(F-006 基準 23・25・33、F-004 基準 27)。どの試験も、このファイルの原本を変えない。
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Browser, Locator } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BROWSERS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  WEB_DIR,
  addressOf,
  alertText,
  buttonOf,
  choose,
  clickBlank,
  closePage,
  commandOf,
  diskPath,
  escapeRegExp,
  expectClean,
  expectItems,
  expectPlace,
  folderNameOf,
  folderOf,
  footerOf,
  isOpenInTree,
  itemOf,
  itemsOf,
  menuItemOf,
  middleOf,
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
  detailsOf,
} from './explorer-harness.js';
import type { Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

const FILES = {
  'docs/one.txt': 'one',
  'docs/sub/two.txt': 'two',
  'docs/sub/deep/three.txt': 'three',
  // The orders by the name, the size, the time and the type all differ
  'list/a.txt': 'a'.repeat(3_000),
  'list/b.png': png(400, 200, [255, 0, 0]),
  'list/c.md': 'c'.repeat(1_000),
  'list/d.txt': 'd'.repeat(2_000),
  'list/folder-x/x.txt': 'x',
  'pictures/letter.docx': 'the text of the letter',
  'pictures/paper.pdf': pdf(['0 0 1']),
  'pictures/photo.png': png(400, 200, [255, 0, 0]),
  'readme.txt': 'readme',
};
const ROOT = ['docs', 'empty', 'list', 'pictures', 'readme.txt'];
/** Bigger than the other files of the folder, so that it is the last by the size */
const PADDING = 5_000;
const inList = (...names: string[]): string[] => names.map((name) => `list/${name}`);
const TIMES: Readonly<Record<string, string>> = { 'b.png': '2026-01-05T00:00:00Z', 'c.md': '2026-02-05T00:00:00Z', 'a.txt': '2026-03-05T00:00:00Z', 'd.txt': '2026-04-05T00:00:00Z' };

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  // The bytes after the end of a PNG are ignored by those that read it
  stack = await site.start({ ...FILES, 'list/b.png': Buffer.concat([FILES['list/b.png'], Buffer.alloc(PADDING)]) });
  place(stack, 'empty', {});
  for (const [name, time] of Object.entries(TIMES)) fs.utimesSync(diskPath(stack, `list/${name}`), new Date(time), new Date(time));
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

describe('画面のソース', () => {
  it('(F-006 基準 33) 画面のソースが REST API の経路を書くのは、文書とバージョンの内容の取得だけで、書き込みの要求を自分で送らない', () => {
    const sources = fs
      .readdirSync(path.join(WEB_DIR, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file))
      .map((file) => ({ file, text: fs.readFileSync(path.join(WEB_DIR, 'src', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '') }));
    expect(sources.length).toBeGreaterThan(0);
    for (const { file, text } of sources) {
      expect([...text.matchAll(/\/api\/(?!documents\/|versions\/)[^'"`\s]*/g)].map(([found]) => found), file).toEqual([]);
      expect(text, file).not.toMatch(/\/views\b|XMLHttpRequest|sendBeacon|method\s*:\s*['"`](?:POST|PUT|PATCH|DELETE)/);
    }
  });
});

describe.each(BROWSERS)('エクスプローラーの領域と表示 × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

  async function open(url?: string): Promise<Session> {
    session = await openPage(browser, stack, url === undefined ? {} : { url });
    return session;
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

  it.each(['直結', '逆プロキシの /filetto/'])(
    `(F-006 基準 23) ${engine} × %s: 最初の画面に原本の項目と木が出て、領域がエクスプローラーと同じ位置に在る`,
    async (opening) => {
      const { page } = await open(opening === '直結' ? `${stack.apiOrigin}/` : undefined);
      await expectItems(page, ROOT);
      // Folders come before files
      expect((await pathsOf(page)).at(-1)).toBe('readme.txt');
      await expectPlace(page, '');
      for (const folder of ['', 'docs', 'empty', 'list', 'pictures']) await expect.poll(() => folderNameOf(page, folder).isVisible(), { ...WAIT, message: `木の「${folder}」` }).toBe(true);
      expect(await placeTabsOf(page).allInnerTexts().then((names) => names.map(squeeze))).toEqual(['書類']);
      expect(squeeze(await footerOf(page).innerText())).toContain('5 個の項目');
      expect(squeeze(await footerOf(page).innerText())).not.toContain('選択');
      expect(await alertText(page)).toBe('');

      const boxOf = async (target: Locator): Promise<{ left: number; top: number; right: number; bottom: number }> => {
        const box = await target.boundingBox();
        if (box === null) throw new Error('領域が見えていません');
        return { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height };
      };
      const tabs = await boxOf(page.getByRole('tablist', { name: 'タブ', exact: true }));
      const row = [];
      for (const target of [buttonOf(page, '戻る'), buttonOf(page, '進む'), buttonOf(page, '上へ'), buttonOf(page, '最新の情報に更新'), addressOf(page), searchFieldOf(page)]) row.push(await boxOf(target));
      const commands = await boxOf(page.getByRole('toolbar', { name: 'コマンド バー', exact: true }));
      const [tree, items, preview, footer] = [await boxOf(treeOf(page)), await boxOf(itemsOf(page)), await boxOf(previewOf(page)), await boxOf(footerOf(page))];
      const SLACK = 1;
      for (const [index, box] of row.entries()) {
        expect(box.top, 'タブの下').toBeGreaterThanOrEqual(tabs.bottom - SLACK);
        expect(box.bottom, 'コマンド バーの上').toBeLessThanOrEqual(commands.top + SLACK);
        if (index > 0) expect(box.left, '左から順に並ぶ').toBeGreaterThanOrEqual((row[index - 1]?.right ?? 0) - SLACK);
      }
      for (const box of [tree, items, preview]) {
        expect(box.top).toBeGreaterThanOrEqual(commands.bottom - SLACK);
        expect(box.top).toBeLessThan(footer.top);
      }
      expect(tree.right).toBeLessThanOrEqual(items.left + SLACK);
      expect(items.right).toBeLessThanOrEqual(preview.left + SLACK);
      expect(footer.bottom).toBeGreaterThan(850);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 23) ${engine}: 木は、クリックと Enter で移動し、→ で開き、← で閉じる`,
    async () => {
      const { page } = await open();
      await folderNameOf(page, 'docs').click();
      await expectItems(page, ['docs/one.txt', 'docs/sub']);
      await expectPlace(page, 'docs');

      await folderOf(page, 'docs').focus();
      if (await isOpenInTree(page, 'docs')) await page.keyboard.press('ArrowLeft');
      await expect.poll(() => folderOf(page, 'docs/sub').isVisible(), WAIT).toBe(false);
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => folderOf(page, 'docs/sub').isVisible(), WAIT).toBe(true);
      await expect.poll(() => folderOf(page, 'docs').getAttribute('aria-expanded'), WAIT).toBe('true');
      await page.keyboard.press('ArrowLeft');
      await expect.poll(() => folderOf(page, 'docs/sub').isVisible(), WAIT).toBe(false);
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => folderOf(page, 'docs/sub').isVisible(), WAIT).toBe(true);
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await expectItems(page, ['docs/sub/deep', 'docs/sub/two.txt']);
      await expectPlace(page, 'docs/sub');
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 23) ${engine}: 戻る・進む・上へは、たどった場所のとおりに動き、動けないときは無効になる`,
    async () => {
      const { page } = await open();
      for (const name of ['戻る', '進む', '上へ']) expect(await buttonOf(page, name).isDisabled(), name).toBe(true);
      await openFolder(page, 'docs/sub');

      await buttonOf(page, '戻る').click();
      await expectPlace(page, 'docs');
      await buttonOf(page, '進む').click();
      await expectPlace(page, 'docs/sub');
      await expect.poll(() => buttonOf(page, '進む').isDisabled(), WAIT).toBe(true);
      await buttonOf(page, '上へ').click();
      await expectPlace(page, 'docs');
      await expectItems(page, ['docs/one.txt', 'docs/sub']);
      // Going up is a move of its own: back leads to where it started
      await buttonOf(page, '戻る').click();
      await expectPlace(page, 'docs/sub');
      await expectItems(page, ['docs/sub/deep', 'docs/sub/two.txt']);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 23) ${engine}: アドレス バーは、パンくずで移動し、余白のクリックで入力欄に替わり、Enter で移動、Esc で戻る。無い場所は誤りを知らせる`,
    async () => {
      const { page } = await open();
      const field = page.getByRole('textbox', { name: 'アドレス', exact: true });
      await openFolder(page, 'docs/sub');
      await addressOf(page).getByRole('button', { name: 'docs', exact: true }).click();
      await expectPlace(page, 'docs');

      const box = await addressOf(page).boundingBox();
      if (box === null) throw new Error('アドレス バーが見えていません');
      await page.mouse.click(box.x + box.width - 12, box.y + box.height / 2);
      await expect.poll(() => field.inputValue(), WAIT).toBe('docs');
      await field.fill('docs/sub/deep');
      await page.keyboard.press('Enter');
      await expectPlace(page, 'docs/sub/deep');
      await expectItems(page, ['docs/sub/deep/three.txt']);

      await page.keyboard.press('Alt+D');
      await field.fill('list');
      await page.keyboard.press('Escape');
      await expect.poll(() => field.count(), WAIT).toBe(0);
      await expectPlace(page, 'docs/sub/deep');

      await page.keyboard.press('Alt+D');
      await field.fill('no-such-folder');
      await page.keyboard.press('Enter');
      await expect.poll(() => alertText(page), WAIT).not.toBe('');
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 25) ${engine}: 詳細・一覧・大アイコンを切り替えられ、大アイコンは PDF と画像の縮小表示を出し、作れない文書には壊れた画像を出さない`,
    async () => {
      const opened = await open();
      const { page } = opened;
      await openFolder(page, 'pictures');
      const paths = ['pictures/letter.docx', 'pictures/paper.pdf', 'pictures/photo.png'];

      await choose(page, '表示', '詳細');
      expect((await page.getByRole('columnheader').allInnerTexts()).map(squeeze)).toEqual(['名前', '更新日時', '種類', 'サイズ']);
      const cells = (await itemOf(page, 'pictures/photo.png').getByRole('gridcell').allInnerTexts()).map(squeeze);
      expect(cells).toHaveLength(4);
      expect(cells[0]).toBe('photo.png');
      expect(cells.slice(1).every((text) => text !== '')).toBe(true);

      await choose(page, '表示', '一覧');
      await expect.poll(() => page.getByRole('listbox', { name: '項目', exact: true }).getByRole('option').count(), WAIT).toBe(3);
      expect(await page.getByRole('grid', { name: '項目', exact: true }).count()).toBe(0);
      await expectItems(page, paths);
      const small = await itemOf(page, 'pictures/photo.png').boundingBox();

      await choose(page, '表示', '大アイコン');
      const pictures = (relative: string): Promise<Array<{ done: boolean; long: number }>> =>
        itemOf(page, relative)
          .locator('img')
          .evaluateAll((images) => (images as HTMLImageElement[]).map((image) => ({ done: image.complete, long: Math.max(image.naturalWidth, image.naturalHeight) })));
      for (const relative of ['pictures/paper.pdf', 'pictures/photo.png']) await expect.poll(() => pictures(relative), WAIT).toEqual([{ done: true, long: 256 }]);
      await expect.poll(() => opened.calls.filter((call) => /\/thumbnail/.test(call)).length, WAIT).toBeGreaterThanOrEqual(3);
      await expect.poll(async () => (await pictures('pictures/letter.docx')).every(({ done, long }) => done && long > 0), WAIT).toBe(true);
      await expectItems(page, paths);
      expect((await itemOf(page, 'pictures/photo.png').boundingBox())?.height ?? 0).toBeGreaterThan((small?.height ?? Infinity) * 2);

      await commandOf(page, '表示').click();
      expect(await menuItemOf(page, '大アイコン').getAttribute('aria-checked')).toBe('true');
      expect(await menuItemOf(page, '詳細').getAttribute('aria-checked')).toBe('false');
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 25) ${engine}: 列の見出しと「並べ替え」のメニューで、名前・更新日時・種類・サイズの昇順と降順に並ぶ`,
    async () => {
      const { page } = await open();
      await openFolder(page, 'list');
      await choose(page, '表示', '詳細');
      const headerOf = (name: string): Locator => page.getByRole('columnheader', { name: new RegExp(`^${name}`) });
      const files = async (): Promise<Array<string | null>> => (await pathsOf(page)).filter((relative) => relative !== 'list/folder-x');
      const ORDERS = { 更新日時: inList('b.png', 'c.md', 'a.txt', 'd.txt'), サイズ: inList('c.md', 'd.txt', 'a.txt', 'b.png'), 名前: inList('a.txt', 'b.png', 'c.md', 'd.txt') };

      for (const [column, order] of Object.entries(ORDERS)) {
        await headerOf(column).click();
        await expect.poll(() => headerOf(column).getAttribute('aria-sort'), WAIT).toBe('ascending');
        await expect.poll(() => pathsOf(page), WAIT).toEqual(['list/folder-x', ...order]);
        await headerOf(column).click();
        await expect.poll(() => headerOf(column).getAttribute('aria-sort'), WAIT).toBe('descending');
        await expect.poll(files, WAIT).toEqual([...order].reverse());
      }

      // The two files of the same type stand next to each other
      await choose(page, '並べ替え', '種類');
      await choose(page, '並べ替え', '昇順');
      await expect.poll(() => headerOf('種類').getAttribute('aria-sort'), WAIT).toBe('ascending');
      await expect.poll(async () => Math.abs((await pathsOf(page)).indexOf('list/a.txt') - (await pathsOf(page)).indexOf('list/d.txt')), WAIT).toBe(1);
      expect((await pathsOf(page))[0]).toBe('list/folder-x');
      await choose(page, '並べ替え', 'サイズ');
      await choose(page, '並べ替え', '降順');
      await expect.poll(files, WAIT).toEqual([...ORDERS.サイズ].reverse());
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 25) ${engine}: 列の境を動かすと、見出しと中身の幅が変わり、並びは変わらない`,
    async () => {
      const { page } = await open();
      await openFolder(page, 'list');
      await choose(page, '表示', '詳細');
      const header = page.getByRole('columnheader', { name: /^名前/ });
      const widthOf = async (target: Locator): Promise<number> => (await target.boundingBox())?.width ?? 0;
      const [box, order, sorted] = [await header.boundingBox(), await pathsOf(page), await header.getAttribute('aria-sort')];
      if (box === null) throw new Error('列の見出しが見えていません');

      await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 82, box.y + box.height / 2, { steps: 8 });
      await page.mouse.up();

      await expect.poll(() => widthOf(header), WAIT).toBeLessThan(box.width - 40);
      const cell = itemOf(page, 'list/a.txt').getByRole('gridcell').first();
      // The width still changes for a moment after the drag, and the two are not measured at once
      await expect.poll(async () => Math.abs((await widthOf(cell)) - (await widthOf(header))), WAIT).toBeLessThan(4);
      expect(await pathsOf(page)).toEqual(order);
      expect(await header.getAttribute('aria-sort')).toBe(sorted);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 25) ${engine}: 「フィルター」で選んだ種類のファイルだけが残り、「すべて」で戻る`,
    async () => {
      const { page } = await open();
      await openFolder(page, 'list');
      await choose(page, '表示', '詳細');
      const kind = squeeze(await itemOf(page, 'list/a.txt').getByRole('gridcell').nth(2).innerText());
      const files = async (): Promise<Array<string | null>> => (await pathsOf(page)).filter((relative) => relative !== 'list/folder-x').sort();

      await commandOf(page, 'フィルター').click();
      await page.getByRole('menuitemradio', { name: new RegExp(`^${escapeRegExp(kind)}`) }).click();
      await expect.poll(files, WAIT).toEqual(inList('a.txt', 'd.txt'));
      await page.keyboard.press('Escape');

      await choose(page, 'フィルター', 'すべて');
      await expect.poll(files, WAIT).toEqual(inList('a.txt', 'b.png', 'c.md', 'd.txt'));
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 23) ${engine}: 空のフォルダーでは「このフォルダーは空です」と 0 個の項目が出る`,
    async () => {
      const { page } = await open();
      await openFolder(page, 'empty');
      await expect.poll(() => page.getByText('このフォルダーは空です').isVisible(), WAIT).toBe(true);
      expect(squeeze(await footerOf(page).innerText())).toContain('0 個の項目');
      expect(await pathsOf(page)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-004 基準 27) ${engine}: 表示・メニュー・縮小表示・PDF と画像のプレビュー・詳細・ごみ箱・検索を使う間、CSP の違反が 1 つも出ない`,
    async () => {
      const opened = await open();
      const { page } = opened;
      const policy = (await page.reload())?.headers()['content-security-policy'] ?? '';
      expect(policy).toContain("default-src 'self'");
      expect(policy).not.toContain('unsafe-inline');
      expect(policy).not.toContain("'unsafe-eval'");

      await openFolder(page, 'pictures');
      for (const display of ['一覧', '詳細', '大アイコン']) await choose(page, '表示', display);
      await selectItems(page, ['pictures/paper.pdf']);
      await expect.poll(() => middleOf(previewOf(page)), WAIT).toEqual([0, 0, 255]);
      await selectItems(page, ['pictures/photo.png']);
      await expect.poll(() => middleOf(previewOf(page)), WAIT).toEqual([255, 0, 0]);
      await nameOf(page, 'pictures/photo.png').click({ button: 'right' });
      await menuItemOf(page, 'プロパティ').click();
      await detailsOf(page).waitFor();
      await clickBlank(page, 'right');
      await page.getByRole('menu').waitFor();
      await page.keyboard.press('Escape');
      await buttonOf(page, '新しいタブ').click();
      await buttonOf(page, 'ごみ箱').click();
      await page.getByText('ごみ箱は空です').waitFor();
      await searchFieldOf(page).fill('nosuchword');
      await page.keyboard.press('Enter');
      await page.getByText('「nosuchword」は見つかりませんでした').filter({ visible: true }).first().waitFor();
      await expectClean(opened);

      // A violation would be seen: one is made on purpose
      const seen = (): Promise<string[]> => page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations);
      await page.evaluate(() => {
        const style = document.createElement('style');
        style.textContent = 'body { outline: 0 }';
        document.head.append(style);
      });
      await expect.poll(async () => (await seen()).length, WAIT).toBeGreaterThan(0);
      await opened.context.close();
      session = undefined;
    },
    TEST_TIMEOUT,
  );
});
