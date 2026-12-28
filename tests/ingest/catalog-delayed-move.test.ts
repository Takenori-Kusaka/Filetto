import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openFileKeys } from '../../src/files/index.js';
import type { FileKeys } from '../../src/files/index.js';
import { openCatalog } from '../../src/ingest/index.js';
import type { Catalog } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

const START = Date.parse('2026-03-01T12:00:00.000Z');

describe('移動先が次の走査へ回ったときの移動(openCatalog)', () => {
  let root: string;
  let ledger: Ledger;
  let fileKeys: FileKeys;
  let catalog: Catalog;
  let now: number;

  const write = (name: string, content: string, modifiedMs: number): void => {
    const target = path.join(root, 'source', name);
    fs.writeFileSync(target, content);
    fs.utimesSync(target, new Date(modifiedMs), new Date(modifiedMs));
  };

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-delayed-')));
    fs.mkdirSync(path.join(root, 'source'));
    ledger = openLedger({ path: path.join(root, 'test.db') });
    fileKeys = openFileKeys(ledger);
    now = START;
    catalog = openCatalog({ source: await openSourceRoot(path.join(root, 'source')), ledger, fileKeys, clock: () => new Date(now) });
    write('a.txt', 'alpha', START - 60_000);
    await catalog.scan();
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('F-002/AC-3 同じ大きさの新しいファイルが次へ回った走査では、消えた側も次まで待ち、次の走査で移動とみなして識別子を引き継ぐ', async () => {
    const key = fileKeys.assign('a.txt');
    fs.rmSync(path.join(root, 'source', 'a.txt'));
    write('b.txt', 'alpha', START);

    const first = await catalog.scan();
    expect(first.deferred).toEqual(['b.txt']);
    expect(first.removed).toEqual([]);

    now = START + 60_000;
    const second = await catalog.scan();
    expect(second.moved).toEqual([{ from: 'a.txt', to: 'b.txt' }]);
    expect(second.removed).toEqual([]);
    expect(fileKeys.find('b.txt')).toBe(key);
    expect(fileKeys.find('a.txt')).toBeUndefined();
    expect(catalog.files().map((file) => file.path)).toEqual(['b.txt']);
  });

  it('F-002/AC-42 次へ回ったファイルの大きさが違えば、消えた側は待たずに消えたとみなす', async () => {
    fs.rmSync(path.join(root, 'source', 'a.txt'));
    write('b.txt', 'different size', START);

    expect((await catalog.scan()).removed).toEqual(['a.txt']);
  });

  it('F-002/AC-42 待った後に内容が違うと分かったら、消えた・足されたとみなす', async () => {
    fs.rmSync(path.join(root, 'source', 'a.txt'));
    write('b.txt', 'gamma', START);

    expect((await catalog.scan()).removed).toEqual([]);
    now = START + 60_000;
    const second = await catalog.scan();
    expect(second.removed).toEqual(['a.txt']);
    expect(second.added).toEqual(['b.txt']);
    expect(second.moved).toEqual([]);
  });
});
