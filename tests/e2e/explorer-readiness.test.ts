// 検索の準備の知らせ(F-007 基準 7・8・9)を、実際のサーバーにつないで、chromium・firefox・webkit のそれぞれで確かめる。
// 準備中を見られる長さに保つため、読み取りは、試験が放すまで止まる偽の部品で行う。
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { IngestionParts } from '../../src/ingest/index.js';
import {
  BROWSERS,
  SETUP_TIMEOUT,
  TEST_TIMEOUT,
  WAIT,
  buttonOf,
  choose,
  closePage,
  expectItems,
  extractionOf,
  folderNameOf,
  footerOf,
  itemOf,
  openFolder,
  openPage,
  openSite,
  place,
  searchFieldOf,
  squeeze,
  untilSearchable,
} from './explorer-harness.js';
import type { Session, Site } from './explorer-harness.js';
import type { Stack } from './harness.js';

const PENDING = '検索できるように準備しています';
const CAUGHT_UP = '検索の準備が終わりました';
/** The promise: the message goes away within this time after nothing waits */
const GONE_LIMIT_MS = 10_000;
/** Longer than the interval at which the screen asks again */
const SEVERAL_ASKS_MS = 4000;
const SEARCHES = /^GET \/api\/search\?/;

// --- Reading that stops until it is released

const gates = new Map<string, { readonly opened: Promise<void>; readonly open: () => void }>();
function gateOf(key: string): { readonly opened: Promise<void>; readonly open: () => void } {
  let gate = gates.get(key);
  if (gate === undefined) {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    gates.set(key, (gate = { opened, open }));
  }
  return gate;
}
const release = (key: string): void => gateOf(key).open();

/** `hold:<key> …` waits for the release, and `fail:<reason>` cannot be read */
const PARTS: IngestionParts = {
  openExtractor: () => ({
    versions: { extractor: 'fake held 1' },
    extract: async ({ name, content }) => {
      const text = Buffer.from(content).toString('utf8');
      const held = /^hold:(\S+)/.exec(text)?.[1];
      if (held !== undefined) await gateOf(held).opened;
      const reason = /^fail:(\w+)/.exec(text)?.[1];
      if (reason === 'unsupported') return { status: 'unsupported' };
      if (reason === 'timeout' || reason === 'empty' || reason === 'error') return { status: 'failed', reason, message: 'on purpose', durationMs: 1 };
      return extractionOf(name, content);
    },
    close: async () => undefined,
  }),
};

// --- The server, seen from outside of the screen

async function pendingOf(stack: Stack): Promise<number> {
  return ((await (await fetch(`${stack.apiOrigin}/api/readiness`)).json()) as { pending: number }).pending;
}

/** Another application puts the file, so the screen is not told */
async function putFromOutside(stack: Stack, path: string, content: string): Promise<void> {
  const response = await fetch(`${stack.apiOrigin}/api/files/content?path=${encodeURIComponent(path)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: content });
  expect(response.status).toBe(201);
}

// --- The screen

const bandOf = async (page: Page): Promise<string> => /\d+ 件を検索できるように準備しています/.exec(squeeze(await footerOf(page).innerText()))?.[0] ?? '';
const expectBand = (page: Page, text: string): Promise<void> => expect.poll(() => bandOf(page), WAIT).toBe(text);
/** What the marks in the item say */
const marksOf = (page: Page, path: string): Promise<Array<string | null>> => itemOf(page, path).getByRole('img').evaluateAll((marks) => marks.map((mark) => mark.getAttribute('aria-label')));
const upload = (page: Page, files: Readonly<Record<string, string>>): Promise<void> =>
  page.getByLabel('アップロードするファイル', { exact: true }).setInputFiles(Object.entries(files).map(([name, content]) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(content) })));
const resultsOf = (page: Page): Locator => page.getByRole('list', { name: '見つかった箇所', exact: true });
const againOf = (page: Page): Locator => buttonOf(page, '検索し直す');

async function searchFor(page: Page, words: string): Promise<void> {
  await searchFieldOf(page).fill(words);
  await page.keyboard.press('Enter');
}

/** Remembers every dialog, every alert with a text, and every sound and notification of the browser */
function recordNoises(): void {
  const noises: string[] = [];
  Object.defineProperty(window, 'noises', { value: noises });
  const note = (noise: string): void => void (noises.includes(noise) || noises.push(noise));
  new MutationObserver(() => {
    for (const element of document.querySelectorAll('dialog, [role="dialog"], [role="alertdialog"], [role="alert"]')) {
      const text = (element.textContent ?? '').trim();
      if (element.getAttribute('role') !== 'alert' || text !== '') note(`${element.getAttribute('role') ?? 'dialog'}: ${text}`);
    }
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  HTMLMediaElement.prototype.play = () => {
    note('play');
    return Promise.resolve();
  };
  for (const name of ['AudioContext', 'webkitAudioContext', 'Notification']) {
    const original = (window as unknown as Record<string, (new (...given: unknown[]) => object) | undefined>)[name];
    if (original === undefined) continue;
    const watched = new Proxy(original, {
      construct(target, given) {
        note(name);
        return new target(...(given as unknown[]));
      },
    });
    Object.defineProperty(window, name, { value: watched, configurable: true });
  }
}
const noisesOf = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { noises: string[] }).noises);

let site: Site;
let stack: Stack;

beforeAll(async () => {
  site = await openSite();
  stack = await site.start({ 'start.txt': 'start', ...Object.fromEntries(BROWSERS.map(({ engine }) => [`find-${engine}.txt`, `early${engine} at first`])) }, {}, PARTS);
  // The scan leaves the files alone for 2 seconds, and only then counts them as waiting
  for (const word of ['start', ...BROWSERS.map(({ engine }) => `early${engine}`)]) await untilSearchable(stack, word, 1);
}, SETUP_TIMEOUT);

afterAll(async () => {
  for (const { open } of gates.values()) open();
  await site?.close();
}, SETUP_TIMEOUT);

describe.each(BROWSERS)('検索の準備の知らせ × $engine', ({ engine, type }) => {
  let browser: Browser;
  let session: Session | undefined;

  const key = (name: string): string => `${engine}-${name}`;
  const searches = (): string[] => (session?.calls ?? []).filter((call) => SEARCHES.test(call));
  async function open(): Promise<Page> {
    await expect.poll(() => pendingOf(stack), WAIT).toBe(0);
    session = await openPage(browser, stack, { init: recordNoises });
    return session.page;
  }

  beforeAll(async () => {
    browser = await type.launch();
  }, SETUP_TIMEOUT);
  afterAll(async () => {
    await browser?.close();
  });
  afterEach(async () => {
    for (const gate of gates.values()) gate.open();
    const opened = session;
    session = undefined;
    await closePage(opened);
  });

  it(
    `F-007/AC-7 F-007/AC-8 ${engine}: アップロードすると、下の帯に準備中の件数が出て、そのファイルだけに印が付き、読み終えると 10 秒以内にどちらも消える。音・ダイアログ・重なる通知は出ない`,
    async () => {
      const folder = `up-${engine}`;
      place(stack, folder, { 'sub/': '' });
      const page = await open();
      await openFolder(page, folder);
      expect(await bandOf(page)).toBe('');
      await upload(page, { 'plain.txt': `plain ${engine}` });
      await expect.poll(() => marksOf(page, `${folder}/plain.txt`), WAIT).toEqual([]);

      await upload(page, { 'a.txt': `hold:${key('a')} worda${engine}`, 'b.txt': `hold:${key('b')} wordb${engine}` });
      await expectBand(page, `2 件を${PENDING}`);
      await expectItems(page, ['a.txt', 'b.txt', 'plain.txt', 'sub'].map((name) => `${folder}/${name}`));
      await expect.poll(async () => [await marksOf(page, `${folder}/a.txt`), await marksOf(page, `${folder}/b.txt`)], WAIT).toEqual([[PENDING], [PENDING]]);
      expect(await marksOf(page, `${folder}/plain.txt`)).toEqual([]);
      expect(await marksOf(page, `${folder}/sub`)).toEqual([]);

      release(key('a'));
      await expectBand(page, `1 件を${PENDING}`);
      await expect.poll(async () => [await marksOf(page, `${folder}/a.txt`), await marksOf(page, `${folder}/b.txt`)], WAIT).toEqual([[], [PENDING]]);

      release(key('b'));
      await expect.poll(() => pendingOf(stack), { ...WAIT, interval: 20 }).toBe(0);
      await expect.poll(async () => [await bandOf(page), await marksOf(page, `${folder}/b.txt`)], { timeout: GONE_LIMIT_MS }).toEqual(['', []]);
      expect(await noisesOf(page)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-8 ${engine}: 準備中の印の在る一覧からごみ箱へ移り、別のフォルダーを開くと、印を新しくする読み直しに妨げられずに、そのフォルダーの一覧が出る`,
    async () => {
      const folder = `leave-${engine}`;
      const other = `other-${engine}`;
      place(stack, folder, { 'sub/': '' });
      place(stack, other, { 'sub/': '', 'deep/': '' });
      const page = await open();
      await openFolder(page, folder);
      await upload(page, { 'a.txt': `hold:${key('leave')} leave${engine}` });
      await expect.poll(() => marksOf(page, `${folder}/a.txt`), WAIT).toEqual([PENDING]);
      await buttonOf(page, 'ごみ箱').click();
      await page.getByText('ごみ箱は空です').waitFor();
      await folderNameOf(page, other).click();
      await expectItems(page, [`${other}/deep`, `${other}/sub`]);
      release(key('leave'));
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-8 ${engine}: どの表示でも、読み取れなかったファイルの印から理由を読め、検索できるファイルとフォルダーには印が無い。読み取れなかったファイルは帯の件数に入らない`,
    async () => {
      const folder = `failed-${engine}`;
      place(stack, folder, {
        'error.txt': `fail:error ${engine}`,
        'timeout.txt': `fail:timeout ${engine}`,
        'empty.txt': `fail:empty ${engine}`,
        'unsupported.zip': `fail:unsupported ${engine}`,
        'ready.txt': `ready ${engine}`,
        'sub/': '',
      });
      const states = async (): Promise<unknown[]> =>
        ((await (await fetch(`${stack.apiOrigin}/api/files?path=${folder}&include=readiness`)).json()) as { entries: { readiness?: string }[] }).entries.map(({ readiness }) => readiness);
      await expect.poll(async () => (await states()).filter((state) => state === 'failed').length, WAIT).toBe(4);
      const page = await open();
      await openFolder(page, folder);

      const expected = {
        'error.txt': ['検索できません: 読み取れませんでした'],
        'timeout.txt': ['検索できません: 時間内に読み取れませんでした'],
        'empty.txt': ['検索できません: 文字が見つかりませんでした'],
        'unsupported.zip': ['検索できません: 中身を検索できない種類のファイルです'],
        'ready.txt': [],
        sub: [],
      };
      for (const layout of ['詳細', '一覧', '大アイコン']) {
        await choose(page, '表示', layout);
        const marks = async (): Promise<object> => Object.fromEntries(await Promise.all(Object.keys(expected).map(async (name) => [name, await marksOf(page, `${folder}/${name}`)] as const)));
        await expect.poll(marks, { ...WAIT, message: layout }).toEqual(expected);
        expect(await itemOf(page, `${folder}/timeout.txt`).getByRole('img').isVisible(), layout).toBe(true);
      }
      expect(await bandOf(page)).toBe('');
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-8 ${engine}: ほかのアプリが置いた直後のファイルの印も、検索できるようになれば、操作をしなくても消える`,
    async () => {
      const folder = `outside-${engine}`;
      place(stack, folder, { 'sub/': '' });
      const page = await open();
      await openFolder(page, folder);
      // Held, because a slow machine may read the file before the screen shows its mark
      place(stack, folder, { 'fresh.txt': `hold:${key('fresh')} fresh ${engine}` });
      await buttonOf(page, '最新の情報に更新').click();
      await expect.poll(() => marksOf(page, `${folder}/fresh.txt`), WAIT).toEqual([PENDING]);
      release(key('fresh'));

      const state = async (): Promise<unknown> =>
        ((await (await fetch(`${stack.apiOrigin}/api/files?path=${folder}&include=readiness`)).json()) as { entries: { name: string; readiness?: string }[] }).entries.find(({ name }) => name === 'fresh.txt')?.readiness;
      await expect.poll(state, WAIT).toBe('ready');
      await expect.poll(() => marksOf(page, `${folder}/fresh.txt`), { timeout: GONE_LIMIT_MS }).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-9 ${engine}: 準備中に検索した結果は、準備が終わっても変わらず、検索し直すボタンが出て、押すと新しい文書も出る`,
    async () => {
      const word = `early${engine}`;
      const page = await open();
      await putFromOutside(stack, `late-${engine}.txt`, `hold:${key('late')} ${word} arrived late`);
      await searchFor(page, word);
      await expect.poll(() => resultsOf(page).getByRole('listitem').count(), WAIT).toBe(1);
      await resultsOf(page).getByRole('button', { name: new RegExp(word) }).click();
      const passage = page.getByRole('region', { name: '該当箇所', exact: true });
      await expect.poll(async () => (await passage.locator('mark').allInnerTexts()).map(squeeze), WAIT).toEqual([`${word} at first`]);
      await expectBand(page, `1 件を${PENDING}`);
      const shown = async (): Promise<string[]> => [squeeze(await resultsOf(page).innerText()), squeeze(await passage.innerText())];
      const before = await shown();
      expect(await againOf(page).count()).toBe(0);

      release(key('late'));
      await expect.poll(() => againOf(page).isVisible(), WAIT).toBe(true);
      expect(await page.getByText(CAUGHT_UP).filter({ visible: true }).count()).toBe(1);
      await expectBand(page, '');
      await page.waitForTimeout(SEVERAL_ASKS_MS);
      expect(await shown()).toEqual(before);
      expect(await againOf(page).isVisible()).toBe(true);
      expect(searches()).toHaveLength(1);

      await againOf(page).click();
      await expect.poll(() => resultsOf(page).locator(':scope > li').count(), WAIT).toBe(2);
      expect(squeeze(await resultsOf(page).innerText())).toContain(`late-${engine}.txt`);
      await expect.poll(() => againOf(page).count(), WAIT).toBe(0);
      expect(searches()).toHaveLength(2);
      expect(await noisesOf(page)).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-9 ${engine}: 検索した後に準備が始まったときも、終わると検索し直すボタンが出る。準備中が無かった間は出ない`,
    async () => {
      const word = `early${engine}`;
      const page = await open();
      await searchFor(page, word);
      await expect.poll(() => resultsOf(page).isVisible(), WAIT).toBe(true);
      await page.waitForTimeout(SEVERAL_ASKS_MS);
      expect(await againOf(page).count()).toBe(0);

      await putFromOutside(stack, `later-${engine}.txt`, `hold:${key('later')} other`);
      // The person comes back to this window from the application that has put the file
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expectBand(page, `1 件を${PENDING}`);
      expect(await againOf(page).count()).toBe(0);

      release(key('later'));
      await expect.poll(() => againOf(page).isVisible(), WAIT).toBe(true);
      expect(searches()).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  it(
    `F-007/AC-9 ${engine}: 準備中に検索して 0 件だったときも、準備が終わると検索し直すボタンが出て、押すと見つかる`,
    async () => {
      const word = `only${engine}`;
      const page = await open();
      await putFromOutside(stack, `only-${engine}.txt`, `hold:${key('only')} ${word}`);
      await searchFor(page, word);
      await expect.poll(() => page.getByText(`「${word}」は見つかりませんでした`).filter({ visible: true }).count(), WAIT).toBeGreaterThanOrEqual(1);
      await expectBand(page, `1 件を${PENDING}`);

      release(key('only'));
      await expect.poll(() => againOf(page).isVisible(), WAIT).toBe(true);
      expect(await page.getByText(`「${word}」は見つかりませんでした`).filter({ visible: true }).count()).toBeGreaterThanOrEqual(1);
      expect(searches()).toHaveLength(1);

      await againOf(page).click();
      await expect.poll(() => resultsOf(page).getByRole('listitem').count(), WAIT).toBe(1);
      await expect.poll(() => againOf(page).count(), WAIT).toBe(0);
    },
    TEST_TIMEOUT,
  );
});
