// エクスプローラー準拠の画面の、フォルダーの作成・名前の変更・コピー・移動・削除・同名の扱い・元に戻す・ごみ箱を、実物のサーバーに
// つないで chromium・firefox・webkit のそれぞれで、画面とディスクの両方で確かめる(F-006 基準 15〜17・29、F-004 基準 11・23)。
import * as fs from 'node:fs';
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BROWSERS,
  QUIET_MS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  addressOf,
  alertText,
  buttonOf,
  closePage,
  commandOf,
  conflictOf,
  diskPath,
  expectDisk,
  expectItems,
  expectPlace,
  folderNameOf,
  invoke,
  itemsOf,
  nameFieldOf,
  nameOf,
  onDisk,
  openFolder,
  openInTree,
  openPage,
  openSite,
  place,
  selectItems,
  squeeze,
  trashed,
  undoOf,
} from './explorer-harness.js';
import type { Files, Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

let site: Site;
let stack: Stack;
/** The server whose trash keeps its items without a limit. Its trash is empty between the tests */
let unlimited: Stack;

beforeAll(async () => {
  site = await openSite();
  stack = await site.start({ 'readme.txt': 'readme' });
  unlimited = await site.start({ 'readme.txt': 'readme' }, { FILETTO_TRASH_RETENTION_DAYS: 'unlimited' });
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
}, SETUP_TIMEOUT);

const trashListOf = (page: Page): Locator => page.getByRole('list', { name: 'ごみ箱の項目', exact: true });
const trashItemOf = (page: Page, relative: string): Locator => trashListOf(page).locator(`[data-path=${JSON.stringify(relative)}]`);

describe.each(BROWSERS)('エクスプローラーの操作 × $engine', ({ engine, type }) => {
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
    `(F-006 基準 15・28) ${engine}: 「新規作成」の「フォルダー」は、フォルダーを作ってすぐ名前の編集に入り、同じ名前が在れば番号を付け、木にも出る`,
    async () => {
      const { page, folder } = await openOwn('new', { 'a.txt': 'a' });
      await invoke(page, '新規作成', 'フォルダー');
      await expect.poll(() => nameFieldOf(page).inputValue(), WAIT).toBe('新しいフォルダー');
      await nameFieldOf(page).fill('企画');
      await page.keyboard.press('Enter');
      await expectItems(page, [`${folder}/a.txt`, `${folder}/企画`]);
      await expectDisk(stack, folder, { 'a.txt': 'a', '企画/': '' });

      for (const name of ['新しいフォルダー', '新しいフォルダー (2)']) {
        await invoke(page, '新規作成', 'フォルダー');
        await expect.poll(() => nameFieldOf(page).inputValue(), WAIT).toBe(name);
        await page.keyboard.press('Escape');
        await expect.poll(() => nameFieldOf(page).count(), WAIT).toBe(0);
      }
      await expectItems(page, ['a.txt', '企画', '新しいフォルダー', '新しいフォルダー (2)'].map((name) => `${folder}/${name}`));
      await expectDisk(stack, folder, { 'a.txt': 'a', '企画/': '', '新しいフォルダー/': '', '新しいフォルダー (2)/': '' });

      await openInTree(page, folder);
      await expect.poll(() => folderNameOf(page, `${folder}/企画`).isVisible(), WAIT).toBe(true);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 15) ${engine}: フォルダーの名前を変えると中の項目ごと変わり、既に在る名前へは変えられず、どちらの内容も残る`,
    async () => {
      const { page, folder } = await openOwn('rename-folder', { 'before/in/x.txt': 'x', 'other/y.txt': 'y' });
      await selectItems(page, [`${folder}/before`]);
      await commandOf(page, '名前の変更').click();
      await nameFieldOf(page).fill('after');
      await page.keyboard.press('Enter');
      await expectItems(page, [`${folder}/after`, `${folder}/other`]);
      await expectDisk(stack, folder, { 'after/in/x.txt': 'x', 'other/y.txt': 'y' });

      await selectItems(page, [`${folder}/after`]);
      await commandOf(page, '名前の変更').click();
      await nameFieldOf(page).fill('other');
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await alertText(page)) !== '' || (await page.getByRole('dialog').count()) > 0, WAIT).toBe(true);
      expect(onDisk(stack, folder)).toEqual({ 'after/in/x.txt': 'x', 'other/y.txt': 'y' });
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 15) ${engine}: 同じフォルダーへの貼り付けは「- コピー」を付けて増やし、元のファイルとフォルダーを変えない`,
    async () => {
      const files = { 'a.txt': 'a', 'sub/b.txt': 'b' };
      const { page, folder } = await openOwn('duplicate', files);
      await selectItems(page, [`${folder}/a.txt`, `${folder}/sub`]);
      await commandOf(page, 'コピー').click();
      await commandOf(page, '貼り付け').click();
      await expectItems(page, ['a.txt', 'a - コピー.txt', 'sub', 'sub - コピー'].map((name) => `${folder}/${name}`));
      await expectDisk(stack, folder, { ...files, 'a - コピー.txt': 'a', 'sub - コピー/b.txt': 'b' });
      expect(await conflictOf(page).count()).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 15) ${engine}: 切り取ったファイルとフォルダーは、貼り付けた先へまとめて移り、元の場所から消える`,
    async () => {
      const { page, folder } = await openOwn('move', { 'a.txt': 'a', 'sub/b.txt': 'b', 'stay.txt': 'stay', 'to/': '' });
      await selectItems(page, [`${folder}/a.txt`, `${folder}/sub`]);
      await commandOf(page, '切り取り').click();
      expect(onDisk(stack, folder)).toEqual({ 'a.txt': 'a', 'sub/b.txt': 'b', 'stay.txt': 'stay', 'to/': '' });
      await nameOf(page, `${folder}/to`).dblclick();
      await expectPlace(page, `${folder}/to`);
      await commandOf(page, '貼り付け').click();
      await expectItems(page, [`${folder}/to/a.txt`, `${folder}/to/sub`]);
      await expectDisk(stack, folder, { 'stay.txt': 'stay', 'to/a.txt': 'a', 'to/sub/b.txt': 'b' });
      await buttonOf(page, '上へ').click();
      await expectItems(page, [`${folder}/stay.txt`, `${folder}/to`]);
    },
    TEST_TIMEOUT,
  );

  const CHOICES = [
    { command: 'コピー', choice: '置き換える' },
    { command: 'コピー', choice: 'スキップ' },
    { command: 'コピー', choice: '両方とも残す' },
    { command: 'コピー', choice: 'キャンセル' },
    { command: '切り取り', choice: '置き換える' },
    { command: '切り取り', choice: 'スキップ' },
    { command: '切り取り', choice: '両方とも残す' },
  ] as const;
  it.each(CHOICES)(
    `(F-006 基準 29) ${engine}: 「$command」の貼り付け先に同じ名前が在ると、置く前に尋ね、「$choice」が同名の全部に効く`,
    async ({ command, choice }) => {
      const at = CHOICES.findIndex((one) => one.command === command && one.choice === choice);
      const old = (name: string): string => `${engine} ${at} old ${name}`;
      const from = { 'from/one.txt': 'new one', 'from/only.txt': 'only', 'from/two.txt': 'new two' };
      const to = { 'to/one.txt': old('one'), 'to/two.txt': old('two') };
      const { page, folder } = await openOwn(`conflict-${at}`, { ...from, ...to });
      await openFolderIn(page, `${folder}/from`);
      await selectItems(page, Object.keys(from).map((name) => `${folder}/${name}`));
      await commandOf(page, command).click();
      await buttonOf(page, '上へ').click();
      await openFolderIn(page, `${folder}/to`);
      await commandOf(page, '貼り付け').click();

      await conflictOf(page).waitFor();
      expect((await conflictOf(page).getByRole('button').allInnerTexts()).map(squeeze)).toEqual(expect.arrayContaining(['置き換える', 'スキップ', '両方とも残す', 'キャンセル']));
      await page.waitForTimeout(QUIET_MS);
      expect(onDisk(stack, folder)).toEqual({ ...from, ...to });
      await conflictOf(page).getByRole('button', { name: choice, exact: true }).click();

      const moved = command === '切り取り';
      const expected: Readonly<Record<typeof choice, Record<string, string>>> = {
        置き換える: { ...(moved ? {} : from), 'to/one.txt': 'new one', 'to/only.txt': 'only', 'to/two.txt': 'new two' },
        スキップ: { ...(moved ? { 'from/one.txt': 'new one', 'from/two.txt': 'new two' } : from), ...to, 'to/only.txt': 'only' },
        両方とも残す: { ...(moved ? { 'from/': '' } : from), ...to, 'to/one (2).txt': 'new one', 'to/only.txt': 'only', 'to/two (2).txt': 'new two' },
        キャンセル: { ...from, ...to },
      };
      if (moved && choice === '置き換える') expected.置き換える['from/'] = '';
      await expect.poll(async () => ({ alert: await alertText(page), disk: onDisk(stack, folder) }), WAIT).toEqual({ alert: '', disk: expected[choice] });
      await expectItems(page, Object.keys(expected[choice]).filter((name) => name.startsWith('to/')).map((name) => `${folder}/${name}`));
      const replaced = choice === '置き換える' ? 1 : 0;
      expect([trashed(stack, old('one')), trashed(stack, old('two'))]).toEqual([replaced, replaced]);
      // Asked once for all of them
      expect(await conflictOf(page).count()).toBe(0);
    },
    TEST_TIMEOUT,
  );

  /** Opens a folder of the current list */
  async function openFolderIn(page: Page, relative: string): Promise<void> {
    await nameOf(page, relative).dblclick();
    await expectPlace(page, relative);
  }

  const UNDONE: ReadonlyArray<{ what: string; act: (page: Page, folder: string) => Promise<void>; after: (files: Record<string, string>) => Record<string, string> }> = [
    {
      what: '名前の変更',
      act: async (page, folder) => {
        await selectItems(page, [`${folder}/a.txt`]);
        await commandOf(page, '名前の変更').click();
        await nameFieldOf(page).fill('renamed.txt');
        await page.keyboard.press('Enter');
      },
      after: ({ 'a.txt': a, ...rest }) => ({ ...rest, 'renamed.txt': a ?? '' }),
    },
    {
      what: 'フォルダーの作成',
      act: async (page) => {
        await invoke(page, '新規作成', 'フォルダー');
        await nameFieldOf(page).waitFor();
        await page.keyboard.press('Escape');
      },
      after: (files) => ({ ...files, '新しいフォルダー/': '' }),
    },
    {
      what: 'コピー',
      act: async (page, folder) => {
        await selectItems(page, [`${folder}/a.txt`, `${folder}/sub`]);
        await commandOf(page, 'コピー').click();
        await commandOf(page, '貼り付け').click();
      },
      after: (files) => ({ ...files, 'a - コピー.txt': files['a.txt'] ?? '', 'sub - コピー/b.txt': files['sub/b.txt'] ?? '' }),
    },
    {
      what: '削除',
      act: async (page, folder) => {
        await selectItems(page, [`${folder}/a.txt`, `${folder}/sub`]);
        await commandOf(page, '削除').click();
      },
      after: ({ 'stay.txt': stay }) => ({ 'stay.txt': stay ?? '' }),
    },
  ];
  it.each(UNDONE)(
    `(F-006 基準 16) ${engine}: $what の後に出る「元に戻す」で、画面もディスクも操作の前に戻る`,
    async ({ what, act, after }) => {
      const at = UNDONE.findIndex((one) => one.what === what);
      const files = { 'a.txt': 'a', 'stay.txt': 'stay', 'sub/b.txt': 'b' };
      const { page, folder } = await openOwn(`undo-${at}`, files);
      await act(page, folder);
      await expectDisk(stack, folder, after(files));
      await expect.poll(async () => squeeze((await page.getByRole('status').allInnerTexts()).join(' ')), WAIT).not.toBe('');

      await undoOf(page).first().click();
      await expectDisk(stack, folder, files);
      await expectItems(page, [`${folder}/a.txt`, `${folder}/stay.txt`, `${folder}/sub`]);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 16) ${engine}: 移動は「もっと見る」の「元に戻す」で、元のフォルダーへ戻る`,
    async () => {
      const files = { 'a.txt': 'a', 'to/b.txt': 'b' };
      const { page, folder } = await openOwn('undo-move', files);
      await selectItems(page, [`${folder}/a.txt`]);
      await commandOf(page, '切り取り').click();
      await openFolderIn(page, `${folder}/to`);
      await commandOf(page, '貼り付け').click();
      await expectDisk(stack, folder, { 'to/a.txt': 'a', 'to/b.txt': 'b' });
      await expectItems(page, [`${folder}/to/a.txt`, `${folder}/to/b.txt`]);
      await invoke(page, 'もっと見る', '元に戻す');
      await expectDisk(stack, folder, files);
      await expectItems(page, [`${folder}/to/b.txt`]);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 17) ${engine}: 一部の項目が失敗しても、ほかの項目は済み、失敗した項目の名前と理由を知らせる`,
    async () => {
      const { page, folder } = await openOwn('partly', { 'missing.txt': 'missing', 'one.txt': `${engine} partly one`, 'two.txt': `${engine} partly two` });
      await selectItems(page, ['missing.txt', 'one.txt', 'two.txt'].map((name) => `${folder}/${name}`));
      fs.rmSync(diskPath(stack, `${folder}/missing.txt`), { maxRetries: 10, retryDelay: 100 });
      await commandOf(page, '削除').click();

      await expect.poll(() => alertText(page), WAIT).toContain('missing.txt');
      const report = await alertText(page);
      expect(report.replaceAll(`${folder}/`, '').replaceAll('missing.txt', '').trim(), '理由').not.toBe('');
      expect(report).not.toMatch(/one\.txt|two\.txt/);
      await expectDisk(stack, folder, {});
      expect([trashed(stack, `${engine} partly one`), trashed(stack, `${engine} partly two`)]).toEqual([1, 1]);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-004 基準 23・11、F-006 基準 8) ${engine}: ごみ箱に、名前・元の場所・日時・サイズ・残り日数が出て、復元でフォルダーごと戻り、内容を消す操作はどこにも無い`,
    async () => {
      const files = { 'a.txt': 'a', 'sub/deep/b.txt': 'b' };
      const { page, folder } = await openOwn('trash', files);
      await selectItems(page, [`${folder}/a.txt`, `${folder}/sub`]);
      await commandOf(page, '削除').click();
      await expectDisk(stack, folder, {});

      await buttonOf(page, 'ごみ箱').click();
      await trashListOf(page).waitFor();
      expect(await itemsOf(page).isVisible()).toBe(false);
      const text = squeeze(await trashItemOf(page, `${folder}/a.txt`).innerText());
      for (const part of ['a.txt', folder, '残り 30 日']) expect(text).toContain(part);
      expect(text).toMatch(/\d{1,2}:\d{2}/);
      expect(text).toMatch(/\d\s*(?:バイト|bytes?|[KMG]?B)/i);

      for (const word of [/完全に削除/, /空にする/, /完全削除/]) expect(await page.getByText(word).count(), String(word)).toBe(0);
      const buttons = (await trashListOf(page).getByRole('button').allInnerTexts()).map(squeeze);
      expect(buttons.filter((name) => /削除|消去/.test(name.replace(/^\S.* を復元$/, '')))).toEqual([]);

      await buttonOf(page, `${folder}/sub を復元`).click();
      await expect.poll(() => trashItemOf(page, `${folder}/sub`).count(), WAIT).toBe(0);
      await expectDisk(stack, folder, { 'sub/deep/b.txt': 'b' });
      expect(await trashItemOf(page, `${folder}/a.txt`).count()).toBe(1);

      // The same name is there again: nothing is restored, nothing is overwritten
      place(stack, folder, { 'a.txt': 'another' });
      await buttonOf(page, `${folder}/a.txt を復元`).click();
      await expect.poll(() => alertText(page), WAIT).toContain(`同じ名前のファイルが在るため復元できません: ${folder}/a.txt`);
      expect(await trashItemOf(page, `${folder}/a.txt`).count()).toBe(1);
      expect(onDisk(stack, folder)).toEqual({ 'a.txt': 'another', 'sub/deep/b.txt': 'b' });

      await folderNameOf(page, folder).click();
      await expectItems(page, [`${folder}/a.txt`, `${folder}/sub`]);
      expect(await trashListOf(page).count()).toBe(0);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-004 基準 23) ${engine}: 空のごみ箱は「ごみ箱は空です」、保持が無期限なら項目に「無期限」が出て、残り日数は出ない`,
    async () => {
      const folder = `${engine}-unlimited`;
      place(unlimited, folder, { 'a.txt': 'a' });
      session = await openPage(browser, unlimited);
      const { page } = session;
      await buttonOf(page, 'ごみ箱').click();
      await expect.poll(() => page.getByText('ごみ箱は空です').isVisible(), WAIT).toBe(true);

      await folderNameOf(page, '').click();
      await nameOf(page, folder).dblclick();
      await expect.poll(async () => squeeze(await addressOf(page).innerText()), WAIT).toContain(folder);
      await selectItems(page, [`${folder}/a.txt`]);
      await commandOf(page, '削除').click();
      await expectDisk(unlimited, folder, {});
      await buttonOf(page, 'ごみ箱').click();
      const item = trashItemOf(page, `${folder}/a.txt`);
      await expect.poll(async () => squeeze((await item.allInnerTexts()).join(' ')), WAIT).toContain('無期限');
      expect(await item.innerText()).not.toContain('残り');

      await buttonOf(page, `${folder}/a.txt を復元`).click();
      await expectDisk(unlimited, folder, { 'a.txt': 'a' });
      await expect.poll(() => page.getByText('ごみ箱は空です').isVisible(), WAIT).toBe(true);
    },
    TEST_TIMEOUT,
  );
});
