import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contentHashOf } from '../../src/derived/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { openTrash, openTrashedContents, sweepExpired } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';
import type { VersionStore } from '../../src/version/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-01-02T03:04:05.678Z');

const sha256 = (text: string): string => contentHashOf(Buffer.from(text));

describe('ゴミ箱の項目の内容のハッシュ(openTrashedContents)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledgerPath: string;
  let ledger: Ledger;
  let trash: Trash;
  let now: number;

  const clock = (): Date => new Date(now);

  function put(relativePath: string, content: string): void {
    fs.writeFileSync(path.join(sourceDir, relativePath), content);
  }

  /** Where the trash keeps the content of an item */
  const bodyOf = (id: string): string => path.join(trashDir, id);

  /** The hashes in ascending order; undefined stays undefined */
  async function hashes(contents = openTrashedContents({ trashPath: trashDir, ledger })): Promise<string[] | undefined> {
    const found = await contents.hashes();
    return found === undefined ? undefined : [...found].sort();
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-trashed-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    ledgerPath = path.join(tempRoot, 'ledger.db');
    fs.mkdirSync(sourceDir);
    now = START;
    ledger = openLedger({ path: ledgerPath });
    trash = await openTrash({ source: await openSourceRoot(sourceDir), trashPath: trashDir, ledger, clock });
    put('a.txt', 'apple');
    put('b.txt', 'banana');
    put('copy.txt', 'apple');
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('F-002/AC-5 空のゴミ箱は、空の集合(undefined ではない)', async () => {
    expect(await hashes()).toEqual([]);
  });

  it('F-002/AC-5 ゴミ箱へ移した項目の内容の SHA-256 の集合を返す。原本に在るだけのものは入らない', async () => {
    await trash.moveToTrash('a.txt');
    expect(await hashes()).toEqual([sha256('apple')]);

    await trash.moveToTrash('b.txt');
    expect(await hashes()).toEqual([sha256('apple'), sha256('banana')].sort());
  });

  it('F-002/AC-5 復元した項目は入らない。同じ内容の別の項目がゴミ箱に残っていれば入る', async () => {
    const contents = openTrashedContents({ trashPath: trashDir, ledger });
    const first = await trash.moveToTrash('a.txt');
    const second = await trash.moveToTrash('copy.txt');
    expect(await hashes(contents)).toEqual([sha256('apple')]);

    await trash.restore(first.id);
    expect(await hashes(contents)).toEqual([sha256('apple')]);

    await trash.restore(second.id);
    expect(await hashes(contents)).toEqual([]);
  });

  it('F-002/AC-5 保持期間の経過で消した項目は入らない', async () => {
    const contents = openTrashedContents({ trashPath: trashDir, ledger });
    await trash.moveToTrash('a.txt');
    now = START + 20 * DAY_MS;
    await trash.moveToTrash('b.txt');
    expect(await hashes(contents)).toHaveLength(2);

    now = START + 31 * DAY_MS;
    const versions = { deleteAll: async () => 0 } as unknown as VersionStore;
    const report = await sweepExpired({ trashPath: trashDir, ledger, versions, retention: { kind: 'days', days: 30 }, clock });
    expect(report.purged.map((item) => item.originalPath)).toEqual(['a.txt']);

    expect(await hashes(contents)).toEqual([sha256('banana')]);
  });

  it('F-002/AC-5 2 回目は実体を読み直さない(書き換えても値が変わらない)', async () => {
    const contents = openTrashedContents({ trashPath: trashDir, ledger });
    const item = await trash.moveToTrash('a.txt');
    expect(await hashes(contents)).toEqual([sha256('apple')]);

    fs.writeFileSync(bodyOf(item.id), 'rewritten behind the ledger');

    expect(await hashes(contents)).toEqual([sha256('apple')]);
  });

  it('F-002/AC-5 台帳を開き直して作り直しても、計算した値を覚えている。新しい項目だけを読む', async () => {
    const item = await trash.moveToTrash('a.txt');
    expect(await hashes()).toEqual([sha256('apple')]);
    await trash.moveToTrash('b.txt');
    fs.writeFileSync(bodyOf(item.id), 'rewritten behind the ledger');

    ledger.close();
    ledger = openLedger({ path: ledgerPath });

    expect(await hashes()).toEqual([sha256('apple'), sha256('banana')].sort());
  });

  it('F-002/AC-5 実体を読めない項目が 1 つでも在れば undefined。読めるようになれば集合を返す', async () => {
    const contents = openTrashedContents({ trashPath: trashDir, ledger });
    await trash.moveToTrash('a.txt');
    const lost = await trash.moveToTrash('b.txt');
    const aside = path.join(tempRoot, 'aside');
    fs.renameSync(bodyOf(lost.id), aside);

    expect(await contents.hashes()).toBeUndefined();

    fs.renameSync(aside, bodyOf(lost.id));
    expect(await hashes(contents)).toEqual([sha256('apple'), sha256('banana')].sort());
  });
});
