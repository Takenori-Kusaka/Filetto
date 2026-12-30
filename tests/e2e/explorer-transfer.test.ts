// エクスプローラー準拠の画面の、ドラッグでの移動・アップロード・共有を、実物のサーバーにつないで chromium・firefox・webkit の
// それぞれで、画面とディスクの両方で確かめる(F-006 基準 27〜30)。共有は、ブラウザの機能を差し替えて、渡された内容まで見る。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  BROWSERS,
  QUIET_MS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  alertText,
  closePage,
  commandOf,
  conflictOf,
  dropFromPc,
  expectDisk,
  expectItems,
  expectSelected,
  folderNameOf,
  holdUploads,
  invoke,
  itemsOf,
  nameOf,
  onDisk,
  openFolder,
  openInTree,
  openPage,
  openSite,
  place,
  selectItems,
  trashed,
  undoOf,
} from './explorer-harness.js';
import type { Files, OpenOptions, Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

let site: Site;
let stack: Stack;
/** The files on the PC of the person */
let pc = '';

beforeAll(async () => {
  site = await openSite();
  stack = await site.start({ 'readme.txt': 'readme' });
  pc = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-e2e-pc-'));
  fs.mkdirSync(path.join(pc, 'album', 'summer'), { recursive: true });
  fs.writeFileSync(path.join(pc, 'one.txt'), 'one from the PC');
  fs.writeFileSync(path.join(pc, '二.bin'), Buffer.from([0, 1, 2, 253, 254, 255]));
  fs.writeFileSync(path.join(pc, 'album', 'top.txt'), 'top');
  fs.writeFileSync(path.join(pc, 'album', 'summer', 'sea.txt'), 'sea');
}, SETUP_TIMEOUT);

afterAll(async () => {
  await site?.close();
  if (pc !== '') fs.rmSync(pc, { recursive: true, force: true, maxRetries: 5 });
}, SETUP_TIMEOUT);

interface Shared {
  readonly name: string;
  readonly text: string;
}

/** Runs in the page: a browser that can share files, and that keeps what it was given */
function withSharing(): void {
  const given: Array<Promise<Shared[]>> = [];
  Object.defineProperty(window, 'given', { value: given });
  Object.defineProperty(navigator, 'canShare', { configurable: true, value: (data?: ShareData) => (data?.files?.length ?? 0) > 0 });
  Object.defineProperty(navigator, 'share', {
    configurable: true,
    value: async (data: ShareData) => {
      given.push(Promise.all((data.files ?? []).map(async (file) => ({ name: file.name, text: await file.text() }))));
    },
  });
}
/** Runs in the page: a browser without the Web Share API */
function withoutSharing(): void {
  Object.defineProperty(navigator, 'canShare', { configurable: true, value: undefined });
  Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
}
const givenTo = (page: Page): Promise<Shared[][]> => page.evaluate(() => Promise.all((window as unknown as { given: Array<Promise<Shared[]>> }).given));

describe.each(BROWSERS)('エクスプローラーのドラッグ・アップロード・共有 × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

  /** Makes a folder of this test, and opens it */
  async function openOwn(name: string, files: Files, options: OpenOptions = {}): Promise<{ page: Page; folder: string }> {
    const folder = `${engine}-${name}`;
    place(stack, folder, files);
    session = await openPage(browser, stack, options);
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
    `(F-006 基準 27) ${engine}: 選んだ複数の項目を一覧のフォルダーへドラッグすると、全部がそこへ移る`,
    async () => {
      const { page, folder } = await openOwn('drag-list', { 'a.txt': 'a', 'b/c.txt': 'c', 'stay.txt': 'stay', 'to/d.txt': 'd' });
      await selectItems(page, [`${folder}/a.txt`, `${folder}/b`]);
      await nameOf(page, `${folder}/a.txt`).dragTo(nameOf(page, `${folder}/to`));
      await expectItems(page, [`${folder}/stay.txt`, `${folder}/to`]);
      await expectDisk(stack, folder, { 'stay.txt': 'stay', 'to/a.txt': 'a', 'to/b/c.txt': 'c', 'to/d.txt': 'd' });
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 27) ${engine}: 木のフォルダーへドラッグすると移り、選んでいない項目のドラッグは、その項目だけを動かす`,
    async () => {
      const { page, folder } = await openOwn('drag-tree', { 'a.txt': 'a', 'b.txt': 'b' });
      const target = `${engine}-drag-target`;
      fs.mkdirSync(path.join(stack.sourceDir, target));
      await page.keyboard.press('F5');
      await folderNameOf(page, target).waitFor();
      await selectItems(page, [`${folder}/b.txt`]);
      await nameOf(page, `${folder}/a.txt`).dragTo(folderNameOf(page, target));
      await expectItems(page, [`${folder}/b.txt`]);
      await expectDisk(stack, folder, { 'b.txt': 'b' });
      await expectDisk(stack, target, { 'a.txt': 'a' });
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 27) ${engine}: フォルダーを、自分自身や自分の中へドラッグしても、何も動かない`,
    async () => {
      const files = { 'outer/inner/a.txt': 'a' };
      const { page, folder } = await openOwn('drag-itself', files);
      for (const parent of [folder, `${folder}/outer`]) await openInTree(page, parent);
      for (const target of [`${folder}/outer`, `${folder}/outer/inner`]) {
        await nameOf(page, `${folder}/outer`).dragTo(folderNameOf(page, target));
        await page.waitForTimeout(QUIET_MS);
        expect(onDisk(stack, folder)).toEqual(files);
        await expectItems(page, [`${folder}/outer`]);
        expect(await conflictOf(page).count()).toBe(0);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 27・29) ${engine}: ドラッグの先に同じ名前が在ると尋ね、「置き換える」で、在ったほうがゴミ箱へ入る`,
    async () => {
      const old = `${engine} replaced by a drag`;
      const { page, folder } = await openOwn('drag-conflict', { 'a.txt': 'new', 'to/a.txt': old });
      await nameOf(page, `${folder}/a.txt`).dragTo(nameOf(page, `${folder}/to`));
      await conflictOf(page).getByRole('button', { name: '置き換える', exact: true }).click();
      await expectItems(page, [`${folder}/to`]);
      await expectDisk(stack, folder, { 'to/a.txt': 'new' });
      expect(trashed(stack, old)).toBe(1);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 28) ${engine}: 「ファイルのアップロード」で選んだ複数のファイルが、表示中のフォルダーへ、同じ内容で置かれる`,
    async () => {
      const { page, folder } = await openOwn('upload-files', { 'here.txt': 'here' });
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), invoke(page, '新規作成', 'ファイルのアップロード')]);
      expect(chooser.isMultiple()).toBe(true);
      await chooser.setFiles([path.join(pc, 'one.txt'), path.join(pc, '二.bin')]);
      await expectItems(page, ['here.txt', 'one.txt', '二.bin'].map((name) => `${folder}/${name}`));
      for (const name of ['one.txt', '二.bin']) expect(fs.readFileSync(path.join(stack.sourceDir, folder, name))).toEqual(fs.readFileSync(path.join(pc, name)));
      expect(await alertText(page)).toBe('');
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 28・16) ${engine}: 「フォルダーのアップロード」は、フォルダーの構成を保って置き、「元に戻す」で中のファイルがゴミ箱へ入る`,
    async () => {
      const { page, folder } = await openOwn('upload-folder', { 'here.txt': 'here' });
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), invoke(page, '新規作成', 'フォルダーのアップロード')]);
      await chooser.setFiles(path.join(pc, 'album'));
      await expectDisk(stack, folder, { 'here.txt': 'here', 'album/top.txt': 'top', 'album/summer/sea.txt': 'sea' });
      await expectItems(page, [`${folder}/album`, `${folder}/here.txt`]);

      const before = trashed(stack, 'sea');
      await undoOf(page).first().click();
      await expect.poll(() => Object.values(onDisk(stack, folder)).filter((content) => content !== ''), WAIT).toEqual(['here']);
      expect(trashed(stack, 'sea')).toBe(before + 1);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 28) ${engine}: PC のファイルを一覧へ落とすと表示中のフォルダーへ、フォルダーの項目へ落とすとその中へ、構成を保って置かれる`,
    async () => {
      const { page, folder } = await openOwn('drop', { 'here.txt': 'here', 'to/': '' });
      await dropFromPc(itemsOf(page), { 'dropped.txt': 'dropped' });
      await expectItems(page, [`${folder}/dropped.txt`, `${folder}/here.txt`, `${folder}/to`]);
      await expectDisk(stack, folder, { 'dropped.txt': 'dropped', 'here.txt': 'here', 'to/': '' });

      await dropFromPc(itemsOf(page), { trip: { 'a.txt': 'a', 'b.txt': 'b', photos: { 'c.txt': 'c' }, later: {} }, 'loose.txt': 'loose' });
      const listed = { 'dropped.txt': 'dropped', 'here.txt': 'here', 'loose.txt': 'loose', 'trip/a.txt': 'a', 'trip/b.txt': 'b', 'trip/photos/c.txt': 'c', 'trip/later/': '' };
      await expectDisk(stack, folder, { ...listed, 'to/': '' });
      await expectItems(page, ['dropped.txt', 'here.txt', 'loose.txt', 'to', 'trip'].map((name) => `${folder}/${name}`));

      await dropFromPc(nameOf(page, `${folder}/to`), { 'inside.txt': 'inside', more: { 'd.txt': 'd' } });
      await expectDisk(stack, folder, { ...listed, 'to/inside.txt': 'inside', 'to/more/d.txt': 'd' });
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 28) ${engine}: アップロードが終わるまで進み具合が出て、終わると消える`,
    async () => {
      const gate = await holdUploads(stack);
      try {
        const { page, folder } = await openOwn('progress', { 'here.txt': 'here' }, { url: `${gate.origin}/filetto/` });
        const progress = page.getByRole('progressbar', { name: 'アップロードの進み具合', exact: true });
        expect(await progress.count()).toBe(0);
        const [chooser] = await Promise.all([page.waitForEvent('filechooser'), invoke(page, '新規作成', 'ファイルのアップロード')]);
        await chooser.setFiles([path.join(pc, 'one.txt'), path.join(pc, '二.bin')]);
        await expect.poll(() => gate.waiting(), WAIT).toBeGreaterThan(0);
        await expect.poll(() => progress.isVisible(), WAIT).toBe(true);
        expect(onDisk(stack, folder)).toEqual({ 'here.txt': 'here' });

        gate.release();
        await expectItems(page, ['here.txt', 'one.txt', '二.bin'].map((name) => `${folder}/${name}`));
        await expect.poll(() => progress.count(), WAIT).toBe(0);
      } finally {
        gate.release();
        await closePage(session);
        session = undefined;
        await gate.close();
      }
    },
    TEST_TIMEOUT,
  );

  it.each([
    { choice: '置き換える', result: { 'one.txt': 'one from the PC' }, replaced: 1 },
    { choice: 'スキップ', result: { 'one.txt': 'OLD' }, replaced: 0 },
    { choice: '両方とも残す', result: { 'one.txt': 'OLD', 'one (2).txt': 'one from the PC' }, replaced: 0 },
  ])(
    `(F-006 基準 29) ${engine}: アップロードの先に同じ名前が在ると、送る前に尋ね、「$choice」のとおりに置く`,
    async ({ choice, result, replaced }) => {
      const old = `${engine} upload ${choice}`;
      const { page, folder } = await openOwn(`upload-conflict-${['置き換える', 'スキップ', '両方とも残す'].indexOf(choice)}`, { 'one.txt': old });
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), invoke(page, '新規作成', 'ファイルのアップロード')]);
      await chooser.setFiles(path.join(pc, 'one.txt'));
      await conflictOf(page).waitFor();
      expect(onDisk(stack, folder)).toEqual({ 'one.txt': old });
      await conflictOf(page).getByRole('button', { name: choice, exact: true }).click();
      const expected = Object.fromEntries(Object.entries(result).map(([name, content]) => [name, content === 'OLD' ? old : content]));
      await expect.poll(() => conflictOf(page).count(), WAIT).toBe(0);
      await expectDisk(stack, folder, expected);
      await expectItems(page, Object.keys(expected).map((name) => `${folder}/${name}`));
      expect(trashed(stack, old)).toBe(replaced);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 30) ${engine}: 「共有」は、選んだファイルの名前と内容をブラウザの共有の機能へ渡し、フォルダーを含む選択では使えない`,
    async () => {
      const { page, folder } = await openOwn('share', { 'a.txt': 'shared a', '二.txt': '共有する内容', 'c.txt': 'not shared', 'sub/d.txt': 'd' }, { init: withSharing });
      const share = commandOf(page, '共有');
      await selectItems(page, [`${folder}/a.txt`, `${folder}/二.txt`]);
      await expect.poll(() => share.isDisabled(), WAIT).toBe(false);
      await share.click();
      await expect.poll(async () => (await givenTo(page)).map((files) => [...files].sort((a, b) => (a.name < b.name ? -1 : 1))), WAIT).toEqual([
        [
          { name: 'a.txt', text: 'shared a' },
          { name: '二.txt', text: '共有する内容' },
        ],
      ]);
      expect(await alertText(page)).toBe('');

      await nameOf(page, `${folder}/sub`).click();
      await expectSelected(page, [`${folder}/sub`]);
      await expect.poll(() => share.isDisabled(), WAIT).toBe(true);
    },
    TEST_TIMEOUT,
  );

  it(
    `(F-006 基準 30) ${engine}: 共有の機能の無いブラウザでは、ファイルを選んでも「共有」は無効で、理由が示される`,
    async () => {
      const { page, folder } = await openOwn('no-share', { 'a.txt': 'a' }, { init: withoutSharing });
      await selectItems(page, [`${folder}/a.txt`]);
      // The other commands have noticed the selection
      await expect.poll(() => commandOf(page, 'コピー').isDisabled(), WAIT).toBe(false);
      const share = commandOf(page, '共有');
      expect(await share.isDisabled()).toBe(true);
      const reason = await share.evaluate((element) => {
        const described = (element.getAttribute('aria-describedby') ?? '').split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '');
        return [element.closest('[title]')?.getAttribute('title') ?? '', element.getAttribute('aria-description') ?? '', ...described].join(' ').trim();
      });
      expect(reason).toContain('ブラウザ');
    },
    TEST_TIMEOUT,
  );
});
