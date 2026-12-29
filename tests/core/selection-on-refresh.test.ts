import { describe, expect, it } from 'vitest';
import type { ApiCall } from '../../packages/core/src/client.js';
import { createFileBrowser } from '../../packages/core/src/file-browser.js';

const entry = (path: string, kind: 'file' | 'directory') => ({
  name: path.split('/').at(-1) as string,
  path,
  kind,
  size: 0,
  modifiedAt: '2026-01-01T00:00:00.000Z',
});

/** Answers only when the test says so */
function heldCall() {
  const waiting: Array<{ url: string; answer: (body: unknown) => void }> = [];
  const call = ((_method: string, url: string) =>
    new Promise((resolve) => {
      waiting.push({ url, answer: (body) => resolve({ ok: true, status: 200, body }) });
    })) as unknown as ApiCall;
  return { call, waiting };
}

const ROOT = { path: '', entries: [entry('docs', 'directory'), entry('readme.txt', 'file')] };

async function opened() {
  const held = heldCall();
  const browser = createFileBrowser(held.call);
  const first = browser.navigate('');
  held.waiting[0]!.answer(ROOT);
  await first;
  return { browser, waiting: held.waiting };
}

describe('一覧の取り直しと選択', () => {
  it('F-004/AC-5 取り直しの間に選んだ行は、応答の後も選ばれていて、Enter でそのディレクトリへ移動する', async () => {
    const { browser, waiting } = await opened();
    const again = browser.refresh();
    browser.getListProps().onKeyDown({ key: 'ArrowDown' });
    expect(browser.getState().selectedPath).toBe('docs');
    waiting[1]!.answer(ROOT);
    await again;
    expect(browser.getState().selectedPath).toBe('docs');
    browser.getListProps().onKeyDown({ key: 'Enter' });
    expect(waiting[2]!.url).toBe('/api/files?path=docs');
  });

  it('F-004/AC-5 取り直した一覧に、選んだ行が無くなっていれば、選択を外す', async () => {
    const { browser, waiting } = await opened();
    browser.select('readme.txt');
    const again = browser.refresh();
    waiting[1]!.answer({ path: '', entries: [entry('docs', 'directory')] });
    await again;
    expect(browser.getState().selectedPath).toBeNull();
  });

  it('F-004/AC-5 別のディレクトリへ移動したら、選択を外す', async () => {
    const { browser, waiting } = await opened();
    browser.select('docs');
    const moved = browser.navigate('docs');
    waiting[1]!.answer({ path: 'docs', entries: [entry('docs/a.txt', 'file')] });
    await moved;
    expect(browser.getState().selectedPath).toBeNull();
  });
});
