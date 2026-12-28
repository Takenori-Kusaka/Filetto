import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openCatalog } from '../../src/ingest/index.js';
import type { Catalog } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

const START = Date.parse('2026-03-01T12:00:00.000Z');
/** Modification time of files that were finished long before the scan */
const OLD = START - 60 * 60 * 1000;

const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex');

describe('処理済みの内容を列へ戻す(Catalog.requeue)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let source: SourceRoot;
  let ledger: Ledger;

  function put(name: string, content: string): void {
    const target = path.join(sourceDir, name);
    fs.writeFileSync(target, content);
    fs.utimesSync(target, new Date(OLD), new Date(OLD));
  }

  function open(): Catalog {
    return openCatalog({ source, ledger, clock: () => new Date(START) });
  }

  /** Completes everything that waits and returns the contents in the order they came out. */
  function drain(catalog: Catalog): string[] {
    const order: string[] = [];
    for (let guard = 0; guard < 100; guard += 1) {
      const item = catalog.next();
      if (item === undefined) return order;
      order.push(item.contentHash);
      catalog.complete(item.contentHash);
    }
    throw new Error('the queue does not get empty');
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-requeue-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(sourceDir);
    source = await openSourceRoot(sourceDir);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('F-002/AC-45 処理済みの内容が処理待ちに戻り、その内容を持つファイルの数だけ pendingCount に数えられる', async () => {
    put('a.txt', 'same');
    put('b.txt', 'same');
    put('c.txt', 'other');
    const catalog = open();
    await catalog.scan();
    drain(catalog);
    expect(catalog.pendingCount()).toBe(0);

    catalog.requeue(sha256('same'));

    expect(catalog.pendingCount()).toBe(2);
    expect(catalog.isPending('a.txt')).toBe(true);
    expect(catalog.isPending('b.txt')).toBe(true);
    expect(catalog.isPending('c.txt')).toBe(false);
    expect(catalog.next()?.contentHash).toBe(sha256('same'));
    expect(catalog.next()?.file.path).toBe('a.txt');
  });

  it('F-002/AC-45 戻した内容は、待っているものの後ろに、戻した順で並ぶ', async () => {
    for (const name of ['a', 'b', 'c', 'd']) put(`${name}.txt`, name);
    const catalog = open();
    await catalog.scan();
    catalog.complete(sha256('a'));
    catalog.complete(sha256('b'));

    catalog.requeue(sha256('b'));
    catalog.requeue(sha256('a'));

    expect(catalog.pendingCount()).toBe(4);
    expect(drain(catalog)).toEqual(['c', 'd', 'b', 'a'].map(sha256));
  });

  it('F-002/AC-45 もともと処理待ちの内容を戻しても、順番も件数も変わらない', async () => {
    for (const name of ['a', 'b', 'c']) put(`${name}.txt`, name);
    const catalog = open();
    await catalog.scan();

    catalog.requeue(sha256('a'));

    expect(catalog.pendingCount()).toBe(3);
    expect(drain(catalog)).toEqual(['a', 'b', 'c'].map(sha256));
  });

  it('F-002/AC-45 一覧に無い内容(知らない・もう消えた)を戻しても、何も起きない', async () => {
    put('a.txt', 'a');
    put('gone.txt', 'gone');
    const catalog = open();
    await catalog.scan();
    drain(catalog);
    fs.rmSync(path.join(sourceDir, 'gone.txt'));
    await catalog.scan();

    catalog.requeue(sha256('unknown'));
    catalog.requeue(sha256('gone'));

    expect(catalog.pendingCount()).toBe(0);
    expect(catalog.next()).toBeUndefined();
    expect(catalog.isPending('a.txt')).toBe(false);
  });

  it('F-002/AC-45 戻したことは、台帳を開き直しても残る', async () => {
    put('a.txt', 'a');
    put('b.txt', 'b');
    const catalog = open();
    await catalog.scan();
    drain(catalog);
    catalog.requeue(sha256('b'));

    ledger.close();
    ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });

    expect(drain(open())).toEqual([sha256('b')]);
  });
});
