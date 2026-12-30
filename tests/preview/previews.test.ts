// Office 文書の PDF への変換と縮小表示(src/preview)。LibreOffice の代わりに、同じ引数を受ける Node のスクリプトを起動する(F-006 基準 19〜22)。
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openPreviews, PreviewError } from '../../src/preview/index.js';
import type { PreviewErrorReason, PreviewInput, Previews } from '../../src/preview/index.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

interface Context2d {
  fillStyle: string;
  fillRect(x: number, y: number, width: number, height: number): void;
  drawImage(image: unknown, x: number, y: number): void;
  getImageData(x: number, y: number, width: number, height: number): { readonly data: Uint8ClampedArray };
}
interface Canvas {
  getContext(kind: '2d'): Context2d;
  toBuffer(type: string): Buffer;
}
// pdfjs-dist が依存として入れている部品を、pdfjs-dist から辿る。
const canvas = createRequire(createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.mjs'))('@napi-rs/canvas') as {
  createCanvas(width: number, height: number): Canvas;
  loadImage(source: Buffer): Promise<{ readonly width: number; readonly height: number }>;
};

const DAY = 86_400_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** 作業用の写しが残っていないかを探す目印 */
const MARKER = 'marker-of-the-original';

/**
 * LibreOffice の代わり。引数は <作業場所> <LibreOffice の引数…> <入力>。
 * 動きは、作業場所の mode に書かれた語で決まる。片付けに失敗しても残り続けないよう、待つ動きも 40 秒で終わる。
 */
const CONVERTER = `
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
const [work, ...args] = process.argv.slice(2);
const mode = fs.readFileSync(path.join(work, 'mode'), 'utf8');
const input = args.at(-1);
const outdir = args[args.indexOf('--outdir') + 1];
const output = path.join(outdir, path.parse(input).name + '.pdf');
const profile = args.find((arg) => arg.startsWith('-env:UserInstallation='))?.slice('-env:UserInstallation='.length);
const registry = profile && path.join(fileURLToPath(profile), 'user', 'registrymodifications.xcu');
const log = (entry) => fs.appendFileSync(path.join(work, 'log.jsonl'), JSON.stringify(entry) + '\\n');
log({ event: 'start', args, output, input: fs.readFileSync(input, 'utf8'), registry: registry && fs.existsSync(registry) ? fs.readFileSync(registry, 'utf8') : '' });
if (mode === 'hang') {
  const beat = 'setInterval(() => require("node:fs").appendFileSync(process.argv[1], "."), 50); setTimeout(() => process.exit(), 40000);';
  // Windows の Node は、親が終わると子も終わる仕組み(ジョブ)に子を入れる。LibreOffice の子はそうならないので、detached で外す。
  spawn(process.execPath, ['-e', beat, path.join(work, 'child-beat')], { stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32' });
  setInterval(() => fs.appendFileSync(path.join(work, 'parent-beat'), '.'), 50);
  setTimeout(() => process.exit(), 40000);
} else {
  if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, 300));
  // 変換の処理が入力へ書き込んでも、原本に届かないことを確かめるため。
  try { fs.writeFileSync(input, 'scribbled by the converter'); } catch {}
  if (mode !== 'no-output') fs.copyFileSync(path.join(work, 'result.pdf'), output);
  log({ event: 'end' });
  if (mode === 'exit') process.exitCode = 3;
}
`;

interface Call {
  readonly event: 'start' | 'end';
  readonly args: readonly string[];
  readonly output: string;
  readonly input: string;
  readonly registry: string;
}

/** ページごとに [幅, 高さ, 左半分の色, 右半分の色] を塗った PDF */
function pdfOf(...pages: readonly (readonly [width: number, height: number, left: string, right: string])[]): Buffer {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`];
  pages.forEach(([width, height, left, right], index) => {
    const drawing = `${left} rg 0 0 ${width / 2} ${height} re f ${right} rg ${width / 2} 0 ${width / 2} ${height} re f`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << >> /Contents ${4 + index * 2} 0 R >>`);
    objects.push(`<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`);
  });
  let text = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = text.length;
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const table = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${text.length}\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}
const [RED, GREEN, BLUE] = ['1 0 0', '0 1 0', '0 0 1'];
/** 1 ページ目は左が赤・右が青。2 ページ目は形も色も違う */
const TWO_PAGES = pdfOf([600, 300, RED, BLUE], [300, 600, GREEN, GREEN]);

/** 左半分が赤、右半分が青の画像 */
function imageOf(width: number, height: number, type: 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp'): Buffer {
  if (type === 'bmp') {
    const row = Math.ceil((width * 3) / 4) * 4;
    const bmp = Buffer.alloc(54 + row * height);
    bmp.write('BM', 0, 'latin1');
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(width, 18);
    bmp.writeInt32LE(height, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    bmp.writeUInt32LE(row * height, 34);
    for (let y = 0; y < height; y += 1) {
      // BMP の画素は青・緑・赤の順
      for (let x = 0; x < width; x += 1) bmp[54 + y * row + x * 3 + (x < width / 2 ? 2 : 0)] = 255;
    }
    return bmp;
  }
  const target = canvas.createCanvas(width, height);
  const context = target.getContext('2d');
  context.fillStyle = '#ff0000';
  context.fillRect(0, 0, width / 2, height);
  context.fillStyle = '#0000ff';
  context.fillRect(width / 2, 0, width / 2, height);
  return target.toBuffer(`image/${type}`);
}

/** PNG であることを確かめて、大きさと、左右の中ほどの色を返す */
async function look(bytes: Uint8Array): Promise<{ size: readonly [number, number]; left: string; right: string }> {
  const buffer = Buffer.from(bytes);
  expect(buffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
  const image = await canvas.loadImage(buffer);
  const context = canvas.createCanvas(image.width, image.height).getContext('2d');
  context.drawImage(image, 0, 0);
  const colorAt = (x: number): string => {
    const [red = 0, green = 0, blue = 0, alpha = 0] = context.getImageData(Math.floor(image.width * x), Math.floor(image.height / 2), 1, 1).data;
    if (alpha < 250) return 'transparent';
    if (red > 200 && green < 60 && blue < 60) return 'red';
    if (blue > 200 && red < 60 && green < 60) return 'blue';
    return `${red},${green},${blue}`;
  };
  return { size: [image.width, image.height], left: colorAt(0.25), right: colorAt(0.75) };
}

function filesBelow(directory: string): string[] {
  return fs
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

async function expectReason(call: Promise<unknown>, reason: PreviewErrorReason): Promise<void> {
  const error = await call.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(PreviewError);
  expect((error as PreviewError).reason).toBe(reason);
}

class Rig {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-f006-')));
  readonly directory = path.join(this.root, 'previews');
  readonly work = path.join(this.root, 'work');
  readonly script = path.join(this.root, 'converter.mjs');
  opened = 0;

  constructor() {
    fs.mkdirSync(this.directory);
    fs.mkdirSync(this.work);
    fs.writeFileSync(this.script, CONVERTER);
    fs.writeFileSync(path.join(this.work, 'result.pdf'), TWO_PAGES);
    this.mode('ok');
  }

  mode(mode: 'ok' | 'slow' | 'exit' | 'no-output' | 'hang'): void {
    fs.writeFileSync(path.join(this.work, 'mode'), mode);
  }

  open(options: Partial<Parameters<typeof openPreviews>[0]> = {}): Previews {
    return openPreviews({ directory: this.directory, office: { command: process.execPath, args: [this.script, this.work] }, ...options });
  }

  /** 原本を置き、それを読む入力を返す */
  input(name: string, content: string | Uint8Array = MARKER, contentHash = 'a'.repeat(64)): PreviewInput {
    const original = path.join(this.root, `original-${contentHash}`);
    fs.writeFileSync(original, content);
    return {
      name,
      contentHash,
      open: async () => {
        this.opened += 1;
        return fs.createReadStream(original);
      },
    };
  }

  log(): Call[] {
    const file = path.join(this.work, 'log.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Call);
  }

  starts(): Call[] {
    return this.log().filter(({ event }) => event === 'start');
  }

  /** 起動した変換の、入力の写し・出力・利用者の設定のどれも残っていない */
  expectNothingLeft(): void {
    const calls = this.starts();
    expect(calls.length).toBeGreaterThan(0);
    for (const { args, output } of calls) {
      expect(fs.existsSync(args.at(-1) as string), '入力の写し').toBe(false);
      expect(fs.existsSync(output), '変換の出力').toBe(false);
      expect(fs.existsSync(profileOf(args)), '利用者の設定').toBe(false);
    }
    for (const file of filesBelow(this.directory)) expect(fs.readFileSync(file, 'latin1'), file).not.toContain(MARKER);
  }

  dispose(): void {
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

const PROFILE = '-env:UserInstallation=';
function profileOf(args: readonly string[]): string {
  const value = args.find((arg) => arg.startsWith(PROFILE))?.slice(PROFILE.length) ?? '';
  expect(value).toMatch(/^file:\/\/\//);
  return fileURLToPath(value);
}

const hash = (digit: string): string => digit.repeat(64);

describe('Office 文書の変換と縮小表示(openPreviews)', () => {
  let rig: Rig;

  beforeEach(() => {
    rig = new Rig();
  });
  afterEach(() => {
    rig.dispose();
  });

  it('(F-006 基準 19) 6 つの形式を、拡張子の大文字と小文字を区別せずに変換し、変換の結果の PDF をそのまま返す', async () => {
    const previews = rig.open();
    const names = ['a.doc', 'a.docx', 'a.xls', 'a.XLSX', 'a.ppt', 'a.Pptx'];

    for (const [index, name] of names.entries()) {
      const pdf = await previews.pdf(rig.input(name, MARKER, hash(String(index))));
      expect(Buffer.from(pdf).equals(TWO_PAGES), name).toBe(true);
    }

    expect(rig.starts()).toHaveLength(names.length);
  });

  it('(F-006 基準 19) 設定の引数の後に LibreOffice の引数を渡し、最後の引数は、元の名前を含まず拡張子が同じ、内容の同じ写しを指す', async () => {
    await rig.open().pdf(rig.input('--秘密 report;$(x).docx'));

    // 設定の引数(作業場所)が先に渡らなければ、代わりのスクリプトは記録を書けない。
    const [call] = rig.starts() as [Call];
    const { args } = call;
    expect(args).toContain('--headless');
    expect(args[args.indexOf('--convert-to') + 1]).toBe('pdf');
    expect(args).toContain('--outdir');
    const copy = args.at(-1) as string;
    expect(path.isAbsolute(copy)).toBe(true);
    expect(path.extname(copy)).toBe('.docx');
    expect(path.basename(copy)).not.toMatch(/秘密|report|\$|;/);
    expect(call.input).toBe(MARKER);
  });

  it('(F-006 基準 21) 起動の前に、マクロの実行を止める設定を、起動に渡す利用者の設定へ書いてある', async () => {
    await rig.open().pdf(rig.input('macro.xls'));

    const [{ registry }] = rig.starts() as [Call];
    // LibreOffice が読む場所に無い設定は、黙って無視される。
    expect(registry).toMatch(
      /<item\s+oor:path="\/org\.openoffice\.Office\.Common\/Security\/Scripting"\s*>\s*<prop\s+oor:name="DisableMacrosExecution"[^>]*>\s*<value>\s*true\s*<\/value>/,
    );
  });

  it('(F-006 基準 21) 変換の処理が入力へ書き込んでも原本は変わらず、終わると、写しも作業用のファイルも残らない', async () => {
    const input = rig.input('a.docx');

    await rig.open().pdf(input);

    expect(fs.readFileSync(path.join(rig.root, `original-${input.contentHash}`), 'utf8')).toBe(MARKER);
    rig.expectNothingLeft();
  });

  it.each(['exit', 'no-output'] as const)('(F-006 基準 20) 変換の失敗(%s)は failed で、作業用のファイルを残さず、次の要求でやり直す', async (mode) => {
    const previews = rig.open();
    const input = rig.input('a.docx');
    rig.mode(mode);

    await expectReason(previews.pdf(input), 'failed');
    rig.expectNothingLeft();

    rig.mode('ok');
    expect(Buffer.from(await previews.pdf(input)).equals(TWO_PAGES)).toBe(true);
    expect(rig.starts()).toHaveLength(2);
  });

  it('(F-006 基準 20) LibreOffice が無ければ unavailable、起動できなければ failed。Office でない縮小表示は、LibreOffice が無くても返す', async () => {
    const without = openPreviews({ directory: rig.directory });
    await expectReason(without.pdf(rig.input('a.docx')), 'unavailable');
    await expectReason(without.thumbnail(rig.input('a.docx')), 'unavailable');
    expect((await look(await without.thumbnail(rig.input('a.pdf', TWO_PAGES, hash('b'))))).size).toEqual([256, 128]);

    const broken = rig.open({ office: { command: path.join(rig.root, 'no-such-command') } });
    await expectReason(broken.pdf(rig.input('a.docx')), 'failed');
  });

  it('(F-006 基準 20) 時間を超えた変換は、子孫の処理も含めて終わらせて timeout にし、作業用のファイルを残さず、次の変換を妨げない', async () => {
    const previews = rig.open({ timeoutMs: 4_000 });
    rig.mode('hang');

    await expectReason(previews.pdf(rig.input('a.docx')), 'timeout');
    rig.expectNothingLeft();

    // 生きている間は 50 ミリ秒ごとに増えるファイル。
    const beats = (): number[] => ['parent-beat', 'child-beat'].map((name) => fs.statSync(path.join(rig.work, name)).size);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const stopped = beats();
    expect(Math.min(...stopped)).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(beats()).toEqual(stopped);

    rig.mode('ok');
    expect(Buffer.from(await previews.pdf(rig.input('b.docx', MARKER, hash('b')))).equals(TWO_PAGES)).toBe(true);
  });

  it('(F-006 基準 19) 違う内容への同時の要求では、変換を 1 つずつ起動する', async () => {
    const previews = rig.open();
    rig.mode('slow');

    await Promise.all(['1', '2', '3'].map((digit) => previews.pdf(rig.input('a.docx', MARKER, hash(digit)))));

    expect(rig.log().map(({ event }) => event)).toEqual(['start', 'end', 'start', 'end', 'start', 'end']);
  });

  it('(F-006 基準 22) 同じ内容への同時の要求(PDF と縮小表示)は、名前が違っても 1 回の変換にまとめる', async () => {
    const previews = rig.open();
    rig.mode('slow');

    const [first, second, thumbnail] = await Promise.all([previews.pdf(rig.input('a.docx')), previews.pdf(rig.input('b.docx')), previews.thumbnail(rig.input('a.docx'))]);

    expect(Buffer.from(first).equals(TWO_PAGES)).toBe(true);
    expect(Buffer.from(second).equals(TWO_PAGES)).toBe(true);
    expect(await look(thumbnail)).toEqual({ size: [256, 128], left: 'red', right: 'blue' });
    expect(rig.starts()).toHaveLength(1);
  });

  it('(F-006 基準 19) 対象でない種類は、内容を開かずに unsupported。PDF への変換は Office 文書だけ', async () => {
    const previews = rig.open();

    for (const name of ['a.txt', 'a.docx.txt', 'docx', 'a.svg', 'a.pdf', 'a.png']) await expectReason(previews.pdf(rig.input(name)), 'unsupported');
    for (const name of ['a.txt', 'a.png.txt', 'png', 'a.svg']) await expectReason(previews.thumbnail(rig.input(name)), 'unsupported');

    expect(rig.opened).toBe(0);
    expect(rig.starts()).toEqual([]);
  });

  it.each([
    ['a.png', 'png'],
    ['a.JPG', 'jpeg'],
    ['a.jpeg', 'jpeg'],
    ['a.gif', 'gif'],
    ['a.bmp', 'bmp'],
    ['a.webp', 'webp'],
  ] as const)('(F-006 基準 22) 画像 %s の全体を、長辺 256 画素の PNG に縮める', async (name, type) => {
    const thumbnail = await rig.open().thumbnail(rig.input(name, imageOf(1024, 512, type)));

    expect(await look(thumbnail)).toEqual({ size: [256, 128], left: 'red', right: 'blue' });
  });

  it.each([
    ['縦長', [300, 600], [128, 256]],
    ['極端に細長い', [3000, 2], [256, 1]],
    ['ちょうど 256 画素', [256, 100], [256, 100]],
    ['小さい(拡大しない)', [40, 20], [40, 20]],
  ] as const)('(F-006 基準 22) 縦横の比を保つ: %s', async (_label, [width, height], size) => {
    const thumbnail = await rig.open().thumbnail(rig.input('a.png', imageOf(width, height, 'png')));

    expect((await look(thumbnail)).size).toEqual(size);
  });

  it('(F-006 基準 22) PDF と Office 文書の縮小表示は、1 ページ目を縮めた PNG。Office は PDF の変換の結果を使い回す', async () => {
    const previews = rig.open();
    const expected = { size: [256, 128], left: 'red', right: 'blue' };

    expect(await look(await previews.thumbnail(rig.input('a.pdf', TWO_PAGES, hash('b'))))).toEqual(expected);
    expect(rig.starts()).toEqual([]);

    const office = rig.input('a.pptx');
    expect(await look(await previews.thumbnail(office))).toEqual(expected);
    expect(Buffer.from(await previews.pdf(office)).equals(TWO_PAGES)).toBe(true);
    expect(rig.starts()).toHaveLength(1);
  });

  it.each([
    ['a.png', imageOf(512, 256, 'png')],
    ['a.pdf', TWO_PAGES],
  ])('(F-006 基準 22) 壊れた %s は failed で、失敗は残さず、次の要求でやり直す', async (name, good) => {
    const previews = rig.open();

    await expectReason(previews.thumbnail(rig.input(name, 'this is neither an image nor a PDF')), 'failed');

    expect((await look(await previews.thumbnail(rig.input(name, good)))).size).toEqual([256, 128]);
  });

  it('(F-006 基準 20) 原本を開けなければ、変換を起動せずに失敗し、次の要求でやり直す', async () => {
    const previews = rig.open();
    const input = rig.input('a.docx');

    await expect(previews.pdf({ ...input, open: () => Promise.reject(new Error('the original is gone')) })).rejects.toThrow();
    expect(rig.starts()).toEqual([]);

    expect(Buffer.from(await previews.pdf(input)).equals(TWO_PAGES)).toBe(true);
  });

  it('(F-006 基準 22) 2 回目からは、開き直した後も、内容を開かず変換もせずに同じバイト列を返す', async () => {
    const office = rig.input('a.docx');
    const image = rig.input('a.png', imageOf(512, 256, 'png'), hash('b'));
    const all = async (previews: Previews): Promise<Buffer[]> =>
      [await previews.pdf(office), await previews.thumbnail(office), await previews.thumbnail(image)].map((bytes) => Buffer.from(bytes));
    const previews = rig.open();
    const first = await all(previews);
    const { opened } = rig;
    // もし作り直したら、失敗する。
    rig.mode('exit');

    for (const again of [previews, rig.open()]) {
      const next = await all(again);
      expect(next.map((bytes, index) => bytes.equals(first[index] as Buffer))).toEqual([true, true, true]);
    }

    expect(rig.opened).toBe(opened);
    expect(rig.starts()).toHaveLength(1);
  });

  it('(F-006 基準 22) 残してから 30 日を過ぎた結果だけを、openPreviews のときに消す', async () => {
    const [old, recent] = [rig.input('a.docx', MARKER, hash('1')), rig.input('a.docx', MARKER, hash('2'))];
    const previews = rig.open();
    await previews.pdf(old);
    const oldFiles = filesBelow(rig.directory);
    await previews.pdf(recent);
    const recentFiles = filesBelow(rig.directory).filter((file) => !oldFiles.includes(file));
    expect(oldFiles.length).toBeGreaterThan(0);
    expect(recentFiles.length).toBeGreaterThan(0);
    const age = (files: readonly string[], days: number): void => {
      const at = new Date(Date.now() - days * DAY);
      for (const file of files) fs.utimesSync(file, at, at);
    };
    age(oldFiles, 31);
    age(recentFiles, 29);

    const reopened = rig.open();

    await vi.waitFor(() => expect(oldFiles.filter((file) => fs.existsSync(file))).toEqual([]), { timeout: 10_000, interval: 20 });
    await reopened.pdf(recent);
    expect(rig.starts()).toHaveLength(2);
    expect(Buffer.from(await reopened.pdf(old)).equals(TWO_PAGES)).toBe(true);
    expect(rig.starts()).toHaveLength(3);
  });
});
