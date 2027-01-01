// 「置き換える」の後の「元に戻す」、一部だけ行えない貼り付け、使えない名前と失敗した名前の変更(F-007 基準 16〜19)を、
// 実際のサーバーにつないで、chromium・firefox・webkit のそれぞれで、画面とディスクの両方で確かめる。
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BROWSERS,
  QUIET_MS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  alertText,
  buttonOf,
  choose,
  clickBlank,
  closePage,
  commandOf,
  conflictOf,
  dropFromPc,
  expectDisk,
  expectItems,
  expectPlace,
  invoke,
  itemOf,
  itemsOf,
  nameFieldOf,
  nameOf,
  onDisk,
  openFolder,
  openPage,
  openSite,
  place,
  selectItems,
  trashed,
  undoOf,
} from './explorer-harness.js';
import type { Files, FromPc, Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  stack = await site.start({ 'readme.txt': 'readme' });
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

describe.each(BROWSERS)('操作の不具合 × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

  /** Makes a folder of this test, and opens it */
  async function openOwn(name: string, files: Files): Promise<{ page: Page; folder: string }> {
    const folder = `${engine}-${name}`;
    place(stack, folder, files);
    session = await openPage(browser, stack);
    await openFolder(session.page, folder);
    return { page: session.page, folder };
  }
  /** Opens a folder of the current list */
  async function openFolderIn(page: Page, relative: string): Promise<void> {
    await nameOf(page, relative).dblclick();
    await expectPlace(page, relative);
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

  /** The reason is seen, and stands right at the field */
  async function expectReason(page: Page, text: string): Promise<void> {
    const reason = page.getByText(text).filter({ visible: true });
    await expect.poll(() => reason.count(), WAIT).toBe(1);
    await expect
      .poll(async () => {
        const [field, told] = [await nameFieldOf(page).boundingBox(), await reason.boundingBox()];
        if (field === null || told === null) return 'どちらかが見えていません';
        const gap = Math.max(told.y - (field.y + field.height), field.y - (told.y + told.height));
        const overlap = Math.min(told.x + told.width, field.x + field.width) - Math.max(told.x, field.x);
        // It is not hidden below another item
        const isOnTop = await reason.evaluate((element) => {
          const { left, top, width, height } = element.getBoundingClientRect();
          const there = document.elementFromPoint(left + Math.min(width / 2, 20), top + height / 2);
          return there !== null && (element.contains(there) || there.contains(element));
        });
        return gap <= 12 && overlap > 0 && isOnTop ? '接している' : `縦の間 ${gap}、横の重なり ${overlap}、手前に在る ${isOnTop}`;
      }, WAIT)
      .toBe('接している');
  }

  const replace = (page: Page): Promise<void> => conflictOf(page).getByRole('button', { name: '置き換える', exact: true }).click();

  it.each(['コピー', '切り取り'])(
    `F-007/AC-16 ${engine}: 「%s」の貼り付けで、ファイル 2 つとフォルダーを置き換えた後、1 回の「元に戻す」で、置いた項目が無くなり、置き換えられた項目が元のパスへ戻る`,
    async (command) => {
      const old = (name: string): string => `${engine} ${command} old ${name}`;
      const from = { 'from/one.txt': 'new one', 'from/only.txt': 'only', 'from/sub/added.txt': 'added', 'from/sub/x.txt': 'new x', 'from/two.txt': 'new two' };
      const to = { 'to/one.txt': old('one'), 'to/sub/kept.txt': old('kept'), 'to/sub/x.txt': old('x'), 'to/two.txt': old('two') };
      const { page, folder } = await openOwn(command === 'コピー' ? 'copy' : 'move', { ...from, ...to });
      await openFolderIn(page, `${folder}/from`);
      await selectItems(page, ['one.txt', 'only.txt', 'sub', 'two.txt'].map((name) => `${folder}/from/${name}`));
      await commandOf(page, command).click();
      await buttonOf(page, '上へ').click();
      await openFolderIn(page, `${folder}/to`);
      await commandOf(page, '貼り付け').click();
      await replace(page);

      const placed = Object.fromEntries(Object.entries(from).map(([name, content]) => [name.replace('from/', 'to/'), content]));
      await expectDisk(stack, folder, command === 'コピー' ? { ...from, ...placed } : { 'from/': '', ...placed });
      await expectItems(page, ['one.txt', 'only.txt', 'sub', 'two.txt'].map((name) => `${folder}/to/${name}`));
      expect(Object.values(to).map((content) => trashed(stack, content))).toEqual([1, 1, 1, 1]);

      await undoOf(page).first().click();
      await expectDisk(stack, folder, { ...from, ...to });
      await expectItems(page, ['one.txt', 'sub', 'two.txt'].map((name) => `${folder}/to/${name}`));
      expect(await alertText(page)).toBe('');
      expect(Object.values(to).map((content) => trashed(stack, content))).toEqual([0, 0, 0, 0]);
      await buttonOf(page, '上へ').click();
      await openFolderIn(page, `${folder}/from`);
      await expectItems(page, ['one.txt', 'only.txt', 'sub', 'two.txt'].map((name) => `${folder}/from/${name}`));
    },
    TEST_TIMEOUT,
  );

  const UPLOADS: ReadonlyArray<{ what: string; before: (old: string) => Record<string, string>; upload: (page: Page) => Promise<void>; after: Record<string, string> }> = [
    {
      what: '2 つのファイルを選んで、2 つのファイルを',
      before: (old) => ({ 'one.txt': `${old} one`, 'stay.txt': 'stay', 'two.txt': `${old} two` }),
      upload: async (page) => {
        const [chooser] = await Promise.all([page.waitForEvent('filechooser'), invoke(page, '新規作成', 'ファイルのアップロード')]);
        await chooser.setFiles(['one', 'only', 'two'].map((name) => ({ name: `${name}.txt`, mimeType: 'text/plain', buffer: Buffer.from(`new ${name}`) })));
      },
      after: { 'one.txt': 'new one', 'only.txt': 'new only', 'stay.txt': 'stay', 'two.txt': 'new two' },
    },
    {
      what: 'フォルダーを落として、同じ名前のフォルダーの中のファイルを',
      before: (old) => ({ 'album/summer/sea.txt': `${old} sea`, 'album/top.txt': `${old} top` }),
      upload: (page) => dropFromPc(itemsOf(page), { album: { 'top.txt': 'new top', summer: { 'sea.txt': 'new sea', 'sky.txt': 'new sky' } } } satisfies FromPc),
      after: { 'album/summer/sea.txt': 'new sea', 'album/summer/sky.txt': 'new sky', 'album/top.txt': 'new top' },
    },
    {
      what: 'ファイルを落として、同じ名前のフォルダーを',
      before: (old) => ({ 'notes/a.txt': `${old} a`, 'notes/deep/b.txt': `${old} b` }),
      upload: (page) => dropFromPc(itemsOf(page), { notes: 'a file now' }),
      after: { notes: 'a file now' },
    },
  ];
  it.each(UPLOADS)(
    `F-007/AC-16 ${engine}: アップロードで、$what置き換えた後、1 回の「元に戻す」で、置いた項目が無くなり、置き換えられた項目が元のパスへ戻る`,
    async ({ what, before, upload, after }) => {
      const at = UPLOADS.findIndex((one) => one.what === what);
      const files = before(`${engine} upload ${at} old`);
      const { page, folder } = await openOwn(`upload-${at}`, files);
      const namesIn = (disk: Readonly<Record<string, string>>): string[] => [...new Set(Object.keys(disk).map((name) => `${folder}/${name.split('/')[0]}`))];
      await expectItems(page, namesIn(files));
      await upload(page);
      await replace(page);
      await expectDisk(stack, folder, after);
      await expectItems(page, namesIn(after));

      await undoOf(page).first().click();
      await expectDisk(stack, folder, files);
      await expectItems(page, namesIn(files));
      expect(await alertText(page)).toBe('');
      for (const content of Object.values(files)) expect(trashed(stack, content), content).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it.each(['コピー', '切り取り'])(
    `F-007/AC-17 ${engine}: 「%s」した項目の 1 つの先が自分自身の中なら、残りを処理し、できなかった項目の名前と理由を表示する`,
    async (command) => {
      const outer = { 'outer/inner/deep.txt': 'deep' };
      const rest = { 'a.txt': 'a', 'b.txt': 'b', 'outer 2/c.txt': 'c' };
      const { page, folder } = await openOwn(command === 'コピー' ? 'inside-copy' : 'inside-move', { ...outer, ...rest });
      await selectItems(page, ['a.txt', 'b.txt', 'outer', 'outer 2'].map((name) => `${folder}/${name}`));
      await commandOf(page, command).click();
      await openFolderIn(page, `${folder}/outer`);
      await openFolderIn(page, `${folder}/outer/inner`);
      await commandOf(page, '貼り付け').click();

      const placed = Object.fromEntries(Object.entries(rest).map(([name, content]) => [`outer/inner/${name}`, content]));
      await expectDisk(stack, folder, { ...outer, ...placed, ...(command === 'コピー' ? rest : {}) });
      await expectItems(page, ['a.txt', 'b.txt', 'deep.txt', 'outer 2'].map((name) => `${folder}/outer/inner/${name}`));
      await expect.poll(() => alertText(page), WAIT).toMatch(/outer(?! 2).*自分の中へは入れられません/);
      expect(await alertText(page)).not.toMatch(/a\.txt|b\.txt|outer 2/);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-18 ${engine}: 英字 1 文字とコロンで始まる名前を付けようとすると、「この名前は使えません」と表示し、何も変えない`,
    async () => {
      const files = { 'a.txt': 'a', 'sub/b.txt': 'b' };
      const { page, folder } = await openOwn('drive', files);
      for (const [item, name] of [['a.txt', 'A:?'], ['a.txt', 'c:new.txt'], ['sub', 'Z:'], ['sub', 'd:folder']] as const) {
        await selectItems(page, [`${folder}/${item}`]);
        await commandOf(page, '名前の変更').click();
        await nameFieldOf(page).fill(name);
        await page.keyboard.press('Enter');
        await expectReason(page, 'この名前は使えません');
        expect(await nameFieldOf(page).inputValue()).toBe(name);
        await page.keyboard.press('Escape');
        await expect.poll(() => nameFieldOf(page).count(), WAIT).toBe(0);
        expect(onDisk(stack, folder)).toEqual(files);
        await expectItems(page, [`${folder}/a.txt`, `${folder}/sub`]);
      }
    },
    TEST_TIMEOUT,
  );

  it.each(['詳細', '一覧', '大アイコン'])(
    `F-007/AC-19 ${engine} × %s: 名前の変更が失敗すると、入力した名前が残り、入力欄に接して理由が出て、直せば変えられる`,
    async (display) => {
      const files = { 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' };
      const { page, folder } = await openOwn(`rename-${['詳細', '一覧', '大アイコン'].indexOf(display)}`, files);
      await choose(page, '表示', display);
      await selectItems(page, [`${folder}/a.txt`]);
      await commandOf(page, '名前の変更').click();
      await nameFieldOf(page).fill('b.txt');
      await page.keyboard.press('Enter');

      await expectReason(page, '同じ名前の項目が在ります');
      expect(await nameFieldOf(page).inputValue()).toBe('b.txt');
      expect(await itemOf(page, `${folder}/a.txt`).getByRole('textbox').count()).toBe(1);
      expect(onDisk(stack, folder)).toEqual(files);

      await nameFieldOf(page).fill('d.txt');
      await page.keyboard.press('Enter');
      await expectItems(page, ['b.txt', 'c.txt', 'd.txt'].map((name) => `${folder}/${name}`));
      await expectDisk(stack, folder, { 'b.txt': 'b', 'c.txt': 'c', 'd.txt': 'a' });
      await expect.poll(() => nameFieldOf(page).count(), WAIT).toBe(0);
      expect(await page.getByText('同じ名前の項目が在ります').filter({ visible: true }).count()).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-19 ${engine}: ほかの所を押して確定した名前の変更が失敗したときも、入力した名前が残り、入力欄に接して理由が出る`,
    async () => {
      const files = { 'a.txt': 'a', 'b.txt': 'b' };
      const { page, folder } = await openOwn('rename-blur', files);
      await selectItems(page, [`${folder}/a.txt`]);
      await commandOf(page, '名前の変更').click();
      await nameFieldOf(page).fill('b.txt');
      await clickBlank(page);

      await expectReason(page, '同じ名前の項目が在ります');
      await page.waitForTimeout(QUIET_MS);
      expect(await nameFieldOf(page).inputValue()).toBe('b.txt');
      expect(onDisk(stack, folder)).toEqual(files);
    },
    TEST_TIMEOUT,
  );
});
