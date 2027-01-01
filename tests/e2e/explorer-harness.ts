// エクスプローラー準拠の画面(F-006)の試験の補助。サーバーの起動と画面のまとめは harness.ts を使い、
// ここには、画面の要素の引き方・ディスクの確かめ方・PC からのドラッグ・共有の差し替えだけを置く。
// サーバーはテストのファイルごとに 1 つ。ファイルを変える試験は、place で自分のフォルダーを作って使う。
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { chromium, firefox, webkit } from 'playwright';
import type { Browser, BrowserContext, BrowserType, Locator, Page } from 'playwright';
import { expect, vi } from 'vitest';
import type { ExtractionResult } from '../../src/extract/index.js';
import type { IngestionParts } from '../../src/ingest/index.js';
import { buildHost, freePort, startStack } from './harness.js';
import type { Stack } from './harness.js';

export const WEB_DIR = path.resolve(import.meta.dirname, '../../web');
export const SETUP_TIMEOUT = 180_000;
export const TEST_TIMEOUT = 60_000;
/** How long a change of the screen or of the disk is awaited */
export const WAIT = { timeout: 15_000 };
const ACTION_TIMEOUT = 15_000;
/** How long the tests wait before they say that something did NOT happen */
export const QUIET_MS = 500;

export const BROWSERS: ReadonlyArray<{ engine: string; type: BrowserType }> = [
  { engine: 'chromium', type: chromium },
  { engine: 'firefox', type: firefox },
  { engine: 'webkit', type: webkit },
];

export type Files = Readonly<Record<string, string | Uint8Array>>;

// --- The server

/** The text of a file is its content; a PDF and an image have a place on them, and a `.bin` has no text */
export function extractionOf(name: string, content: Uint8Array): ExtractionResult {
  if (name.endsWith('.bin')) return { status: 'failed', reason: 'error', message: 'no text on purpose', durationMs: 1 };
  if (name.endsWith('.pdf')) return { status: 'ok', segments: [{ text: 'pdfword', position: { kind: 'page-box', page: 1, box: [10, 10, 50, 50] } }], usedOcr: false, durationMs: 1 };
  if (name.endsWith('.png')) return { status: 'ok', segments: [{ text: 'pngword', position: { kind: 'image-quad', points: [0, 0, 10, 0, 10, 10, 0, 10] } }], usedOcr: true, durationMs: 1 };
  return { status: 'ok', segments: [{ text: Buffer.from(content).toString('utf8'), position: { kind: 'ordinal', index: 0 } }], usedOcr: false, durationMs: 1 };
}

/** Neither processes nor the network: no model, and the words are cut at the spaces */
function fakeParts(): IngestionParts {
  return {
    openExtractor: () => ({
      versions: { extractor: 'fake 1' },
      extract: async ({ name, content }) => extractionOf(name, content),
      close: async () => undefined,
    }),
    ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
    openTokenizer: async () => ({
      versions: { tokenizer: 'words 1' },
      tokens: (text) =>
        text
          .toLowerCase()
          .split(/[^\p{L}\p{N}]+/u)
          .filter((word) => word !== ''),
    }),
  };
}

export interface Site {
  /** Starts a server that hands out the built screen. `parts` take the place of the fakes of the same name */
  start(files: Files, env?: Readonly<Record<string, string>>, parts?: IngestionParts): Promise<Stack>;
  /** Closes every server that was started, and removes the built screen */
  close(): Promise<void>;
}

/** Builds the screen once (for one file of tests) */
export async function openSite(): Promise<Site> {
  const uiDir = await buildHost(WEB_DIR, []);
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-e2e-empty-site-'));
  fs.writeFileSync(path.join(siteDir, 'index.html'), '');
  const stacks: Stack[] = [];
  return {
    async start(files, env = {}, parts = {}) {
      const stack = await startStack({ siteDir, files, env: { FILETTO_UI_PATH: uiDir, ...env }, ingestion: { parts: { ...fakeParts(), ...parts }, scanIntervalMs: 100 } });
      stacks.push(stack);
      return stack;
    },
    async close() {
      for (const stack of stacks) await stack.close();
      for (const directory of [uiDir, siteDir]) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

/** Waits until the word is found in `count` places, and nothing waits to be read (for `beforeAll`, where `expect.poll` cannot be used) */
export async function untilSearchable(stack: Stack, word: string, count: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const response = await fetch(`${stack.apiOrigin}/api/search?q=${encodeURIComponent(word)}`);
      const { pending, hits } = (await response.json()) as { pending?: number; hits?: unknown[] };
      expect({ pending, hits: hits?.length }).toEqual({ pending: 0, hits: count });
    },
    { timeout: 30_000, interval: 50 },
  );
}

export interface Gate {
  readonly origin: string;
  /** How many uploads are waiting now */
  waiting(): number;
  /** Lets the uploads through, the waiting ones and the later ones */
  release(): void;
  close(): Promise<void>;
}

/** A proxy in front of the server that holds the uploads until they are released (an upload of a test is over too soon to be seen) */
export async function holdUploads(stack: Stack): Promise<Gate> {
  const target = new URL(stack.origin);
  let held: Array<() => void> | null = [];
  const server = http.createServer((request, response) => {
    const forward = (): void => {
      const upstream = http.request(
        { host: target.hostname, port: target.port, method: request.method, path: request.url, headers: { ...request.headers, host: target.host } },
        (answer) => {
          response.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(response);
        },
      );
      upstream.once('error', () => response.destroy());
      request.pipe(upstream);
    };
    if (held !== null && request.method === 'POST' && (request.url ?? '').includes('/api/files/content')) held.push(forward);
    else forward();
  });
  const port = await freePort();
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const release = (): void => {
    const waiting = held ?? [];
    held = null;
    for (const forward of waiting) forward();
  };
  return {
    origin: `http://127.0.0.1:${port}`,
    waiting: () => held?.length ?? 0,
    release,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// --- The disk

export const diskPath = (stack: Stack, relative: string): string => path.join(stack.sourceDir, ...relative.split('/'));

/** Puts files below the folder. A name that ends with `/` is an empty folder */
export function place(stack: Stack, folder: string, files: Files): void {
  fs.mkdirSync(diskPath(stack, folder), { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const target = diskPath(stack, `${folder}/${relative.replace(/\/$/, '')}`);
    if (relative.endsWith('/')) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function contentsBelow(directory: string, prefix = ''): Record<string, string> {
  const found: Record<string, string> = {};
  for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = `${prefix}${dirent.name}`;
    const full = path.join(directory, dirent.name);
    if (!dirent.isDirectory()) found[relative] = fs.readFileSync(full, 'utf8');
    else {
      const below = contentsBelow(full, `${relative}/`);
      if (Object.keys(below).length === 0) found[`${relative}/`] = '';
      else Object.assign(found, below);
    }
  }
  return found;
}

/** Every file below the folder with its content, in the form that `place` takes. A file that vanishes while it is read gives `reading` */
export function onDisk(stack: Stack, folder: string): Record<string, string> {
  try {
    return contentsBelow(diskPath(stack, folder));
  } catch {
    return { reading: '' };
  }
}

export async function expectDisk(stack: Stack, folder: string, expected: Readonly<Record<string, string>>): Promise<void> {
  await expect.poll(() => onDisk(stack, folder), WAIT).toEqual(expected);
}

/** How many files of the trash have the content. The trash is shared by the tests of a file, so the contents must be unique */
export function trashed(stack: Stack, content: string): number {
  if (!fs.existsSync(stack.trashDir)) return 0;
  return Object.values(contentsBelow(stack.trashDir)).filter((found) => found === content).length;
}

// --- The originals

/** The smallest PDF whose pages are each painted with one color (`r g b`, from 0 to 1) */
export function pdf(colors: readonly string[]): Buffer {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${colors.length} /Kids [${colors.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] >>`];
  colors.forEach((color, index) => {
    const content = `${color} rg 0 0 200 300 re f`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Resources << >> /Contents ${4 + index * 2} 0 R >>`);
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let text = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = text.length;
    text += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}

/** A PNG of one color */
export function png(width: number, height: number, color: readonly [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.from([0, ...Array.from({ length: width }, () => color).flat()]);
  const rows = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

// --- The page

export interface Session {
  readonly context: BrowserContext;
  readonly page: Page;
  /** Violations of the CSP that the console reported, and uncaught errors of the page */
  readonly problems: string[];
  /** `<method> <path below /filetto><query>` of every request to the API */
  readonly calls: string[];
}

export interface OpenOptions {
  /** Where the page is opened (default: through the reverse proxy, below /filetto/) */
  readonly url?: string;
  /** Runs in the page before its scripts */
  readonly init?: () => void;
}

/** Opens a fresh page, and waits until the items of the root are listed */
export async function openPage(browser: Browser, stack: Stack, options: OpenOptions = {}): Promise<Session> {
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1440, height: 900 } });
  context.setDefaultTimeout(ACTION_TIMEOUT);
  const page = await context.newPage();
  const problems: string[] = [];
  const calls: string[] = [];
  page.on('console', (message) => {
    if (/content.security.policy/i.test(message.text())) problems.push(message.text());
  });
  page.on('pageerror', (error) => {
    problems.push(`uncaught: ${error.message}`);
  });
  page.on('request', (request) => {
    const url = new URL(request.url());
    const at = url.pathname.indexOf('/api/');
    if (at >= 0) calls.push(`${request.method()} ${url.pathname.slice(at)}${url.search}`);
  });
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.defineProperty(window, 'cspViolations', { value: seen });
    document.addEventListener('securitypolicyviolation', (event) => seen.push(`${event.violatedDirective} ${event.blockedURI} ${event.sample}`));
  });
  if (options.init !== undefined) await page.addInitScript(options.init);
  await page.goto(options.url ?? `${stack.origin}/filetto/`);
  await itemsOf(page).locator('[data-path]').first().waitFor();
  return { context, page, problems, calls };
}

/** No violation of the CSP, and no uncaught error, since the page was opened */
export async function expectClean(session: Session): Promise<void> {
  expect(await session.page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations)).toEqual([]);
  expect(session.problems).toEqual([]);
}

export async function closePage(session: Session | undefined): Promise<void> {
  if (session === undefined) return;
  try {
    await expectClean(session);
  } finally {
    await session.context.close();
  }
}

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const squeeze = (text: string): string => text.replace(/\s+/g, ' ').trim();
const baseName = (relative: string): string => relative.slice(relative.lastIndexOf('/') + 1);

/** The list of the items, in whichever display */
export const itemsOf = (page: Page): Locator => page.getByRole('grid', { name: '項目', exact: true }).or(page.getByRole('listbox', { name: '項目', exact: true }));
/** The tabs of the places. The window on the right has tabs of its own */
export const placeTabsOf = (page: Page): Locator => page.getByRole('tablist', { name: 'タブ', exact: true }).getByRole('tab');
export const itemOf = (page: Page, relative: string): Locator => itemsOf(page).locator(`[data-path=${JSON.stringify(relative)}]`);
/** The name in the item: where a person points at to click it or to drag it */
export const nameOf = (page: Page, relative: string): Locator => itemOf(page, relative).getByText(baseName(relative), { exact: true }).first();
export const pathsOf = (page: Page): Promise<Array<string | null>> => itemsOf(page).locator('[data-path]').evaluateAll((items) => items.map((item) => item.getAttribute('data-path')));
export const selectedOf = (page: Page): Promise<Array<string | null>> =>
  itemsOf(page).locator('[data-path][aria-selected="true"]').evaluateAll((items) => items.map((item) => item.getAttribute('data-path')));

/** The items are exactly these, whatever their order */
export async function expectItems(page: Page, paths: readonly string[]): Promise<void> {
  await expect.poll(async () => (await pathsOf(page)).sort(), WAIT).toEqual([...paths].sort());
}
export async function expectSelected(page: Page, paths: readonly string[]): Promise<void> {
  await expect.poll(async () => (await selectedOf(page)).sort(), WAIT).toEqual([...paths].sort());
}

export const treeOf = (page: Page): Locator => page.getByRole('tree', { name: 'フォルダー', exact: true });
export const folderOf = (page: Page, relative: string): Locator => treeOf(page).locator(`[role="treeitem"][data-folder=${JSON.stringify(relative)}]`);
/** The name of the folder in the tree. The item itself also holds the folders below it */
export const folderNameOf = (page: Page, relative: string): Locator => folderOf(page, relative).getByText(relative === '' ? '書類' : baseName(relative), { exact: true }).first();

/** Waits until the tree, which is read apart from the list, knows that the folder has folders below it. Returns whether it is open */
export async function isOpenInTree(page: Page, relative: string): Promise<boolean> {
  const expanded = (): Promise<string | null> => folderOf(page, relative).getAttribute('aria-expanded');
  await expect.poll(expanded, WAIT).not.toBeNull();
  return (await expanded()) === 'true';
}
/** Opens the folder in the tree with the key, unless it is open. The folder keeps the focus */
export async function openInTree(page: Page, relative: string): Promise<void> {
  await folderOf(page, relative).focus();
  if (!(await isOpenInTree(page, relative))) await page.keyboard.press('ArrowRight');
  await expect.poll(() => folderOf(page, relative).getAttribute('aria-expanded'), WAIT).toBe('true');
}

export const buttonOf = (page: Page, name: string): Locator => page.getByRole('button', { name, exact: true });
export const commandOf = (page: Page, name: string): Locator => page.getByRole('toolbar', { name: 'コマンド バー', exact: true }).getByRole('button', { name, exact: true });
/** An item of the open menu. The name may be followed by the key of the command */
export function menuItemOf(page: Page, name: string): Locator {
  const pattern = new RegExp(`^${escapeRegExp(name)}\\s*(?:$|[(A-Z])`);
  return page.getByRole('menuitem', { name: pattern }).or(page.getByRole('menuitemradio', { name: pattern })).or(page.getByRole('menuitemcheckbox', { name: pattern }));
}
/** Starts a command of a menu of the command bar */
export async function invoke(page: Page, command: string, item: string): Promise<void> {
  await commandOf(page, command).click();
  await menuItemOf(page, item).click();
}
/** Chooses a setting in a menu of the command bar, and closes the menu if it stays open */
export async function choose(page: Page, command: string, item: string): Promise<void> {
  await invoke(page, command, item);
  await page.keyboard.press('Escape');
  await expect.poll(() => page.getByRole('menu').count(), WAIT).toBe(0);
}

export const addressOf = (page: Page): Locator => page.getByRole('navigation', { name: 'アドレス バー', exact: true });
export const crumbsOf = async (page: Page): Promise<string[]> => (await addressOf(page).getByRole('button').allInnerTexts()).map(squeeze).filter((text) => text !== '');
export const searchFieldOf = (page: Page): Locator =>
  page.getByRole('search').getByRole('textbox', { name: '検索する言葉', exact: true }).or(page.getByRole('search').getByRole('searchbox', { name: '検索する言葉', exact: true }));
export const previewOf = (page: Page): Locator => page.getByRole('complementary', { name: 'プレビュー ウィンドウ', exact: true });
export const detailsOf = (page: Page): Locator => page.getByRole('complementary', { name: '詳細ウィンドウ', exact: true });
export const footerOf = (page: Page): Locator => page.getByRole('contentinfo');
export const nameFieldOf = (page: Page): Locator => page.getByRole('textbox', { name: '新しい名前', exact: true });
export const conflictOf = (page: Page): Locator => page.getByRole('dialog', { name: '同じ名前の項目があります', exact: true });
export const undoOf = (page: Page): Locator => buttonOf(page, '元に戻す');

/** The texts of the visible alerts, joined ('' while nothing is reported) */
export async function alertText(page: Page): Promise<string> {
  return squeeze((await page.getByRole('alert').filter({ visible: true }).allInnerTexts()).join(' '));
}

/** Moves into the folder from the root, one level at a time */
export async function openFolder(page: Page, relative: string): Promise<void> {
  const segments = relative.split('/');
  for (let depth = 1; depth <= segments.length; depth += 1) {
    await nameOf(page, segments.slice(0, depth).join('/')).dblclick();
    await expectPlace(page, segments.slice(0, depth).join('/'));
  }
}
/** The address bar shows the folder ('' is the root) */
export async function expectPlace(page: Page, relative: string): Promise<void> {
  await expect.poll(() => crumbsOf(page), WAIT).toEqual(['書類', ...(relative === '' ? [] : relative.split('/'))]);
}

/** Selects exactly these items with the mouse */
export async function selectItems(page: Page, paths: readonly string[]): Promise<void> {
  for (const [index, relative] of paths.entries()) await nameOf(page, relative).click(index === 0 ? {} : { modifiers: ['Control'] });
  await expectSelected(page, paths);
}

/** A point of the list below the last item, where there is nothing */
export async function clickBlank(page: Page, button: 'left' | 'right' = 'left'): Promise<void> {
  const last = await itemsOf(page).locator('[data-path]').last().boundingBox();
  const footer = await footerOf(page).boundingBox();
  if (last === null || footer === null) throw new Error('一覧の余白を測れません');
  const y = last.y + last.height + 60;
  expect(y, '一覧の下に余白が在る').toBeLessThan(footer.y);
  await page.mouse.click(last.x + 40, y, { button });
}

// --- From the PC

/** A file, or a folder (its content is a record), that is dragged from the PC */
export interface FromPc {
  readonly [name: string]: string | FromPc;
}

/**
 * Drops files and folders of the PC. Playwright cannot start a drag outside of the page, so the events are made here, with entries of the
 * form of the File and Directory Entries API (WebKit cannot read the files of a DataTransfer that a script has made). A reader of a folder gives one entry at a time: a browser too may give only a part per call.
 */
export async function dropFromPc(target: Locator, dropped: FromPc): Promise<void> {
  await target.evaluate((element, tree) => {
    type Tree = { readonly [name: string]: string | Tree };
    const fileOf = (name: string, content: string): File => new File([content], name);
    const entryOf = (name: string, content: string | Tree, parent: string): object => {
      const fullPath = `${parent}/${name}`;
      if (typeof content === 'string') return { isFile: true, isDirectory: false, name, fullPath, file: (done: (file: File) => void) => setTimeout(() => done(fileOf(name, content))) };
      return {
        isFile: false,
        isDirectory: true,
        name,
        fullPath,
        createReader: () => {
          const rest = Object.entries(content).map(([child, below]) => entryOf(child, below, fullPath));
          return { readEntries: (done: (entries: object[]) => void) => setTimeout(() => done(rest.splice(0, 1))) };
        },
      };
    };
    const names = Object.entries(tree as Tree);
    const files = names.map(([name, content]) => fileOf(name, typeof content === 'string' ? content : ''));
    const dataTransfer = {
      types: ['Files'],
      files: Object.assign([...files], { item: (index: number) => files[index] ?? null }),
      items: names.map(([name, content], index) => ({ kind: 'file', type: '', getAsFile: () => files[index], webkitGetAsEntry: () => entryOf(name, content, '') })),
      dropEffect: 'none',
      effectAllowed: 'all',
      getData: () => '',
    };
    const { left, top, width, height } = element.getBoundingClientRect();
    for (const type of ['dragenter', 'dragover', 'drop']) {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: left + width / 2, clientY: top + height / 2 });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      const refused = element.dispatchEvent(event);
      // A browser drops only where the page has cancelled the event `dragover`
      if (type === 'dragover' && refused) throw new Error('dragover が取り消されていないので、ここへは落とせません');
    }
  }, dropped);
}

// --- What is drawn

/** The color (r, g, b) at the middle of the only canvas of the area; null while there is none */
export async function middleOf(area: Locator): Promise<number[] | null> {
  const canvas = area.locator('canvas');
  if ((await canvas.count()) !== 1) return null;
  return await canvas.evaluate((element) => {
    const { width, height } = element as HTMLCanvasElement;
    if (width === 0 || height === 0) return null;
    const pixel = (element as HTMLCanvasElement).getContext('2d')?.getImageData(Math.floor(width / 2), Math.floor(height / 2), 1, 1).data;
    return pixel === undefined || (pixel[3] ?? 0) < 200 ? null : [...pixel].slice(0, 3);
  });
}
