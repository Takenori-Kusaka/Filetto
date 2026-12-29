import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/index.js';
import { openFileKeys, openFileMover } from '../../src/files/index.js';
import type { FileKeys, FileMover } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

const A_CONTENT = 'content of docs/a.txt\n';

/** Asks the file system that holds the temporary directories of the tests. */
function ignoresCase(): boolean {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-case-probe-'));
  try {
    fs.writeFileSync(path.join(probe, 'probe.txt'), '');
    return fs.existsSync(path.join(probe, 'PROBE.TXT'));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
}

const CASE_SENSITIVE = !ignoresCase();

describe('移動の先は、ディスクに在るフォルダの表記になる', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledger: Ledger;
  let source: SourceRoot;
  let history: History;
  let fileKeys: FileKeys;
  let mover: FileMover;

  function absolute(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  /** The names on disk, as the directory itself lists them. */
  function namesIn(relativePath: string): string[] {
    return fs.readdirSync(absolute(relativePath)).sort();
  }

  /** Moves and checks the result, the history, the stable ID and the content for the spelling on disk. */
  async function expectMove(from: string, requested: string, to: string, kind: 'move' | 'rename'): Promise<void> {
    const content = fs.readFileSync(absolute(from), 'utf8');
    const key = fileKeys.assign(from);

    expect(await mover.move(from, requested, { via: 'rest' })).toEqual({ kind, from, to });

    expect(history.list()).toHaveLength(1);
    expect(history.list()[0]).toMatchObject({ kind, pathBefore: from, pathAfter: to });
    expect(fileKeys.pathOf(key)).toBe(to);
    expect(fileKeys.find(to)).toBe(key);
    expect(fileKeys.find(requested)).toBe(requested === to ? key : undefined);
    expect(fileKeys.find(from)).toBeUndefined();
    expect(await source.stat(to)).toMatchObject({ path: to, kind: 'file' });
    expect(fs.readFileSync(absolute(to), 'utf8')).toBe(content);
    expect(fs.existsSync(absolute(from))).toBe(false);
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-move-spelling-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(absolute('docs'), { recursive: true });
    fs.mkdirSync(absolute('Public/Sub'), { recursive: true });
    fs.writeFileSync(absolute('docs/a.txt'), A_CONTENT);
    fs.writeFileSync(absolute('Public/b.txt'), 'content of Public/b.txt\n');
    ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });
    source = await openSourceRoot(sourceDir);
    history = openHistory({ ledger });
    fileKeys = openFileKeys(ledger);
    mover = openFileMover({ source, history, fileKeys });
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('F-001/AC-14 在る表記で指した移動は、そのままの表記になる', async () => {
    await expectMove('docs/a.txt', 'Public/x.txt', 'Public/x.txt', 'move');
  });

  it('F-001/AC-14 無いフォルダと新しいファイルの名前は、指した表記のまま作る', async () => {
    await expectMove('docs/a.txt', 'Public/NewDir/X.Txt', 'Public/NewDir/X.Txt', 'move');
    expect(namesIn('Public')).toEqual(['NewDir', 'Sub', 'b.txt']);
    expect(namesIn('Public/NewDir')).toEqual(['X.Txt']);
  });

  it.skipIf(CASE_SENSITIVE)('F-001/AC-14 Public が在るとき public/x.txt への移動は成功し、応答・履歴・安定 ID は Public/x.txt になる', async () => {
    await expectMove('docs/a.txt', 'public/x.txt', 'Public/x.txt', 'move');
    expect(namesIn('')).toEqual(['Public', 'docs']);
  });

  it.skipIf(CASE_SENSITIVE)('F-001/AC-14 入れ子のフォルダは、在る所までを在る表記に、そこから先を指した表記にする', async () => {
    await expectMove('docs/a.txt', 'PUBLIC/sub/New/X.txt', 'Public/Sub/New/X.txt', 'move');
    expect(namesIn('Public/Sub')).toEqual(['New']);
  });

  it.skipIf(CASE_SENSITIVE)('F-001/AC-13 同じフォルダを違う表記で指した先は、移動ではなくリネームになる', async () => {
    await expectMove('Public/b.txt', 'public/c.txt', 'Public/c.txt', 'rename');
  });

  it.skipIf(CASE_SENSITIVE)('F-001/AC-14 違う表記で指したリンクの先も、リンクの名前の、在る表記になる', async () => {
    fs.mkdirSync(absolute('real/inner'), { recursive: true });
    fs.symlinkSync(absolute('real/inner'), absolute('Link'), 'junction');

    await expectMove('docs/a.txt', 'link/x.txt', 'Link/x.txt', 'move');
    expect(namesIn('real/inner')).toEqual(['x.txt']);
  });

  it.skipIf(CASE_SENSITIVE)('F-001/AC-14 REST の応答の to と操作の履歴も Public/x.txt になる', async () => {
    const app = createApp({ source, mover, history });
    const headers = { host: '127.0.0.1:8787', 'content-type': 'application/json' };

    const response = await app.request('/api/files/move', {
      method: 'POST',
      headers,
      body: JSON.stringify({ from: 'docs/a.txt', to: 'public/x.txt' }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'move', from: 'docs/a.txt', to: 'Public/x.txt' });
    const listed = (await (await app.request('/api/history', { headers })).json()) as { items: unknown[] };
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({ pathBefore: 'docs/a.txt', pathAfter: 'Public/x.txt' });
  });
});
