import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openFileKeys } from '../../src/files/index.js';
import type { FileKeys } from '../../src/files/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { openTrash } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

const A_CONTENT = 'content of docs/a.txt \u2014 zzq-6\n';
const B_CONTENT = 'content of docs/b.txt\n';
const FILE_KEY = /^[A-Za-z0-9_-]{1,128}$/;

describe('fileKey の対応(openFileKeys)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let trashDir: string;
  let ledgerPath: string;
  let ledgers: Ledger[];
  let now: Date;

  function clock(): Date {
    return new Date(now.getTime());
  }

  function newLedger(): Ledger {
    const ledger = openLedger({ path: ledgerPath });
    ledgers.push(ledger);
    return ledger;
  }

  function sourceFile(relativePath: string): string {
    return path.join(sourceDir, ...relativePath.split('/'));
  }

  beforeEach(() => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-file-keys-')));
    sourceDir = path.join(tempRoot, 'source');
    trashDir = path.join(tempRoot, 'trash');
    ledgerPath = path.join(tempRoot, 'ledger', 'ledger.db');
    fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
    fs.mkdirSync(trashDir);
    fs.mkdirSync(path.dirname(ledgerPath));
    fs.writeFileSync(path.join(sourceDir, 'docs', 'a.txt'), A_CONTENT);
    fs.writeFileSync(path.join(sourceDir, 'docs', 'b.txt'), B_CONTENT);
    ledgers = [];
    now = new Date('2026-01-02T03:04:05.678Z');
  });

  afterEach(() => {
    for (const ledger of ledgers) {
      try {
        ledger.close();
      } catch {
        // cleanup only
      }
    }
    ledgers = [];
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[11] 割り当て', () => {
    it('Task-6 find は、割り当てていないパスに undefined を返す', () => {
      const fileKeys = openFileKeys(newLedger());

      expect(fileKeys.find('docs/a.txt')).toBeUndefined();
    });

    it('Task-6 assign は fileKey を返し、同じパスへの 2 回目の assign も find も同じ値', () => {
      const fileKeys = openFileKeys(newLedger());

      const first = fileKeys.assign('docs/a.txt');
      const second = fileKeys.assign('docs/a.txt');

      expect(typeof first).toBe('string');
      expect(second).toBe(first);
      expect(fileKeys.find('docs/a.txt')).toBe(first);
    });

    it('Task-6 別のパスの fileKey は別の値', () => {
      const fileKeys = openFileKeys(newLedger());

      const a = fileKeys.assign('docs/a.txt');
      const b = fileKeys.assign('docs/b.txt');
      const c = fileKeys.assign('readme.txt');

      expect(new Set([a, b, c]).size).toBe(3);
      expect(fileKeys.find('docs/a.txt')).toBe(a);
      expect(fileKeys.find('docs/b.txt')).toBe(b);
      expect(fileKeys.find('readme.txt')).toBe(c);
    });
  });

  describe('[12] fileKey の形', () => {
    it('Task-6 fileKey は VersionStore が受け付ける形([A-Za-z0-9_-] の 1〜128 文字)', () => {
      const fileKeys = openFileKeys(newLedger());
      const paths = ['docs/a.txt', 'docs/b.txt', 'readme.txt', '日本語/ファイル 名.txt', 'a/b/c/d/e/f/g.bin'];

      for (const target of paths) {
        expect(fileKeys.assign(target), `fileKey of ${target}`).toMatch(FILE_KEY);
      }
    });
  });

  describe('[13] 台帳に残る', () => {
    it('Task-6 台帳を閉じて開き直し、openFileKeys をやり直しても、同じ fileKey が返る', () => {
      const firstLedger = newLedger();
      const first = openFileKeys(firstLedger);
      const a = first.assign('docs/a.txt');
      const b = first.assign('docs/b.txt');
      firstLedger.close();

      const second = openFileKeys(newLedger());

      expect(second.find('docs/a.txt')).toBe(a);
      expect(second.find('docs/b.txt')).toBe(b);
      expect(second.assign('docs/a.txt')).toBe(a);
      expect(second.find('docs/never-assigned.txt')).toBeUndefined();
    });
  });

  describe('[14] 対応を外す', () => {
    it('Task-6 release は対応を外して fileKey を返し、その後の find は undefined', () => {
      const fileKeys = openFileKeys(newLedger());
      const key = fileKeys.assign('docs/a.txt');
      const other = fileKeys.assign('docs/b.txt');

      const released = fileKeys.release('docs/a.txt');

      expect(released).toBe(key);
      expect(fileKeys.find('docs/a.txt')).toBeUndefined();
      expect(fileKeys.find('docs/b.txt')).toBe(other);
    });

    it('Task-6 release の後の assign は、外した fileKey とは別の新しい値', () => {
      const fileKeys = openFileKeys(newLedger());
      const key = fileKeys.assign('docs/a.txt');
      const other = fileKeys.assign('docs/b.txt');
      fileKeys.release('docs/a.txt');

      const reassigned = fileKeys.assign('docs/a.txt');

      expect(reassigned).toMatch(FILE_KEY);
      expect(reassigned).not.toBe(key);
      expect(reassigned).not.toBe(other);
      expect(fileKeys.find('docs/a.txt')).toBe(reassigned);
    });

    it('Task-6 対応の無いパスの release は undefined', () => {
      const fileKeys = openFileKeys(newLedger());
      fileKeys.assign('docs/b.txt');

      expect(fileKeys.release('docs/a.txt')).toBeUndefined();
    });
  });

  describe('[15] 結び直す', () => {
    it('Task-6 bind(path, key) の後、find(path) は key', () => {
      const fileKeys = openFileKeys(newLedger());
      const key = fileKeys.assign('docs/a.txt');
      expect(fileKeys.release('docs/a.txt')).toBe(key);

      fileKeys.bind('docs/moved.txt', key);

      expect(fileKeys.find('docs/moved.txt')).toBe(key);
      expect(fileKeys.find('docs/a.txt')).toBeUndefined();
    });

    it('Task-6 そのパスに既に別の対応が在るときの bind は例外を投げ、元の対応は変わらない', () => {
      const fileKeys = openFileKeys(newLedger());
      const released = fileKeys.assign('docs/a.txt');
      fileKeys.release('docs/a.txt');
      const occupant = fileKeys.assign('docs/b.txt');
      expect(occupant).not.toBe(released);

      expect(() => fileKeys.bind('docs/b.txt', released)).toThrow();

      expect(fileKeys.find('docs/b.txt')).toBe(occupant);
    });
  });

  describe('[16] パスの表記のゆれ', () => {
    it('Task-6 docs/a.txt・docs\\a.txt・./docs/a.txt は同じ fileKey', () => {
      const fileKeys = openFileKeys(newLedger());

      const key = fileKeys.assign('docs/a.txt');

      expect(fileKeys.find('docs\\a.txt')).toBe(key);
      expect(fileKeys.find('./docs/a.txt')).toBe(key);
      expect(fileKeys.assign('docs\\a.txt')).toBe(key);
      expect(fileKeys.assign('./docs/a.txt')).toBe(key);
    });

    it('Task-6 別の表記で割り当てた対応も、ほかの表記の find・release から見える', () => {
      const fileKeys = openFileKeys(newLedger());

      const key = fileKeys.assign('./docs/a.txt');

      expect(fileKeys.find('docs/a.txt')).toBe(key);
      expect(fileKeys.release('docs\\a.txt')).toBe(key);
      expect(fileKeys.find('./docs/a.txt')).toBeUndefined();
    });
  });

  describe('ゴミ箱と fileKey', () => {
    async function makeTrash(ledger: Ledger, fileKeys?: FileKeys): Promise<Trash> {
      const source = await openSourceRoot(sourceDir);
      return fileKeys === undefined
        ? await openTrash({ source, trashPath: trashDir, ledger, clock })
        : await openTrash({ source, trashPath: trashDir, ledger, clock, fileKeys });
    }

    describe('[17] fileKey の在るファイル', () => {
      it('Task-6 fileKey の在るファイルを moveToTrash すると、find は undefined になる(パスが空く)', async () => {
        const ledger = newLedger();
        const fileKeys = openFileKeys(ledger);
        const trash = await makeTrash(ledger, fileKeys);
        const key = fileKeys.assign('docs/a.txt');
        const other = fileKeys.assign('docs/b.txt');
        expect(fileKeys.find('docs/a.txt')).toBe(key);

        await trash.moveToTrash('docs/a.txt');

        expect(fileKeys.find('docs/a.txt')).toBeUndefined();
        expect(fileKeys.find('docs/b.txt')).toBe(other);
      });

      it('Task-6 restore すると、find は元の fileKey に戻る', async () => {
        const ledger = newLedger();
        const fileKeys = openFileKeys(ledger);
        const trash = await makeTrash(ledger, fileKeys);
        const key = fileKeys.assign('docs/a.txt');
        const item = await trash.moveToTrash('docs/a.txt');
        expect(fileKeys.find('docs/a.txt')).toBeUndefined();

        await trash.restore(item.id);

        expect(fileKeys.find('docs/a.txt')).toBe(key);
        expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
      });
    });

    describe('[18] fileKey の無いファイル', () => {
      it('Task-6 fileKey の無いファイルの moveToTrash・restore は今までどおり動き、fileKey を新しく割り当てない', async () => {
        const ledger = newLedger();
        const fileKeys = openFileKeys(ledger);
        const trash = await makeTrash(ledger, fileKeys);

        const item = await trash.moveToTrash('docs/a.txt');

        expect(item.originalPath).toBe('docs/a.txt');
        expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
        expect(await trash.list()).toEqual([item]);
        expect(fileKeys.find('docs/a.txt')).toBeUndefined();

        const restored = await trash.restore(item.id);

        expect(restored).toEqual(item);
        expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
        expect(await trash.list()).toEqual([]);
        expect(fileKeys.find('docs/a.txt')).toBeUndefined();
      });

      it('Task-6 fileKeys を渡さない openTrash も、moveToTrash・restore が今までどおり動く', async () => {
        const trash = await makeTrash(newLedger());

        const item = await trash.moveToTrash('docs/a.txt');

        expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
        expect(await trash.list()).toEqual([item]);

        const restored = await trash.restore(item.id);

        expect(restored).toEqual(item);
        expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
        expect(await trash.list()).toEqual([]);
      });
    });
  });
});
