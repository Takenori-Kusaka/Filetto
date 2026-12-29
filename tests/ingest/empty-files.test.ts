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
/** Modification time of files that were finished long before the scan */
const OLD = new Date(START - 5 * 60 * 60 * 1000);

describe('空のファイルの移動の見分け(openCatalog)', () => {
  let tempRoot: string;
  let ledger: Ledger;
  let fileKeys: FileKeys;
  let catalog: Catalog;

  function absolute(relativePath: string): string {
    return path.join(tempRoot, 'source', ...relativePath.split('/'));
  }

  function put(relativePath: string, content: string): void {
    fs.mkdirSync(path.dirname(absolute(relativePath)), { recursive: true });
    fs.writeFileSync(absolute(relativePath), content);
    fs.utimesSync(absolute(relativePath), OLD, OLD);
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-empty-files-')));
    fs.mkdirSync(path.join(tempRoot, 'source'));
    ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });
    fileKeys = openFileKeys(ledger);
    const source = await openSourceRoot(path.join(tempRoot, 'source'));
    catalog = openCatalog({ source, ledger, fileKeys, clock: () => new Date(START) });
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each([
    ['別の名前で現れる', 'other.txt'],
    ['別のフォルダに同じ名前で現れる', 'docs/empty.txt'],
  ])('F-002/AC-3 空のファイルが消え、別の空のファイルが%sとき、移動とみなさず、安定 ID を引き継がない', async (_label, appeared) => {
    put('empty.txt', '');
    await catalog.scan();
    const key = fileKeys.assign('empty.txt');

    fs.rmSync(absolute('empty.txt'));
    put(appeared, '');
    const report = await catalog.scan();

    expect(report).toMatchObject({ added: [appeared], removed: ['empty.txt'], moved: [], updated: [], failed: [] });
    expect(catalog.files().map((file) => file.path)).toEqual([appeared]);
    expect(fileKeys.find(appeared)).not.toBe(key);
    expect(fileKeys.pathOf(key)).not.toBe(appeared);
    expect(fileKeys.assign(appeared)).not.toBe(key);
  });

  it('F-002/AC-3 同じ走査に空のファイルの入れ替わりが在っても、中身の在るファイルは移動とみなし、安定 ID を引き継ぐ', async () => {
    put('empty.txt', '');
    put('a.txt', 'x');
    await catalog.scan();
    const emptyKey = fileKeys.assign('empty.txt');
    const key = fileKeys.assign('a.txt');

    fs.rmSync(absolute('empty.txt'));
    put('other.txt', '');
    fs.mkdirSync(absolute('docs'));
    fs.renameSync(absolute('a.txt'), absolute('docs/b.txt'));
    const report = await catalog.scan();

    expect(report).toMatchObject({ added: ['other.txt'], removed: ['empty.txt'], moved: [{ from: 'a.txt', to: 'docs/b.txt' }] });
    expect(fileKeys.find('docs/b.txt')).toBe(key);
    expect(fileKeys.find('a.txt')).toBeUndefined();
    expect(fileKeys.find('other.txt')).not.toBe(emptyKey);
  });

  it('F-002/AC-42 動かない空のファイルは、ほかの空のファイルが現れても、安定 ID が変わらない', async () => {
    put('empty.txt', '');
    await catalog.scan();
    const key = fileKeys.assign('empty.txt');

    put('other.txt', '');
    const report = await catalog.scan();

    expect(report).toMatchObject({ added: ['other.txt'], removed: [], moved: [] });
    expect(fileKeys.find('empty.txt')).toBe(key);
  });
});
