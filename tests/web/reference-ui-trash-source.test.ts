// 参照実装(web/)のソースに対する検査(ブラウザを使わない)。F-004 基準 23:
// 完全削除の予告を出す経路(通知・ポップアップ)を、画面のソースが持たない。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB_DIR = path.resolve(import.meta.dirname, '../../web');
const SRC_DIR = path.join(WEB_DIR, 'src');
const INDEX_HTML = path.join(WEB_DIR, 'index.html');

/** Ways to notify the user outside the screen, or to open a popup */
const NOTICE_PATHS: ReadonlyArray<readonly [string, RegExp]> = [
  ['Notification', /Notification/],
  ['serviceWorker', /serviceWorker/],
  ['PushManager', /PushManager/],
  ['alert(', /\balert\s*\(/],
  ['confirm(', /\bconfirm\s*\(/],
  ['prompt(', /\bprompt\s*\(/],
  ['showModal', /showModal/],
];

function filesBelow(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  const found: string[] = [];
  for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, dirent.name);
    if (dirent.isDirectory()) found.push(...filesBelow(absolute));
    else found.push(absolute);
  }
  return found.sort();
}

function sourceFiles(): string[] {
  return filesBelow(SRC_DIR).filter((file) => /\.tsx?$/.test(file));
}

function relativeToWeb(file: string): string {
  return path.relative(WEB_DIR, file).split(path.sep).join('/');
}

function readIndexHtml(): string {
  if (!fs.existsSync(INDEX_HTML)) throw new Error('web/index.html が在りません');
  return fs.readFileSync(INDEX_HTML, 'utf8');
}

function patternOf(name: string): RegExp {
  const found = NOTICE_PATHS.find(([candidate]) => candidate === name);
  if (found === undefined) throw new Error(`検査の語に ${name} が在りません`);
  return found[1];
}

describe('参照実装のソース(web/): 通知・ポップアップの経路', () => {
  it.each(NOTICE_PATHS)('F-004/AC-23 web/src/ の .ts・.tsx と web/index.html は %s を含まない', (_name, pattern) => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThanOrEqual(1);
    const html = readIndexHtml();

    const found = files.filter((file) => pattern.test(fs.readFileSync(file, 'utf8'))).map(relativeToWeb);
    if (pattern.test(html)) found.push('index.html');

    expect(found).toEqual([]);
  });
});

describe('検査の道具(通知・ポップアップの語の判定)', () => {
  it.each([
    ['Notification', 'new Notification("まもなく完全に削除されます")', true],
    ['Notification', 'await Notification.requestPermission()', true],
    ['serviceWorker', 'navigator.serviceWorker.register("./sw.js")', true],
    ['PushManager', 'if ("PushManager" in window) {}', true],
    ['alert(', 'window.alert("消えます")', true],
    ['alert(', 'alert ("消えます")', true],
    ['alert(', '<div role="alert"></div>', false],
    ['alert(', "element.setAttribute('role', 'alert');", false],
    ['alert(', 'showAlert(message)', false],
    ['confirm(', 'if (confirm("削除しますか")) {}', true],
    ['confirm(', 'const confirmed = true;', false],
    ['prompt(', 'const name = prompt("名前");', true],
    ['showModal', 'dialog.showModal();', true],
    ['showModal', 'dialog.show();', false],
  ] as ReadonlyArray<readonly [string, string, boolean]>)('F-004/AC-23 語 %s は %s に当たるか: %s', (name, text, expected) => {
    expect(patternOf(name).test(text)).toBe(expected);
  });
});
