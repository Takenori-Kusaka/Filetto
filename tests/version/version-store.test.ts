import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VersionStoreError, openVersionStore } from '../../src/version/index.js';
import type {
  VersionRecord,
  VersionStore,
  VersionStoreErrorCode,
} from '../../src/version/index.js';

const encoder = new TextEncoder();

function sha256Hex(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

function sameBytes(actual: Uint8Array, expected: Uint8Array): boolean {
  return Buffer.compare(Buffer.from(actual), Buffer.from(expected)) === 0;
}

/** The call must fail with a VersionStoreError carrying the given code (sync throw or rejection). */
async function expectStoreError(
  call: () => Promise<unknown>,
  code: VersionStoreErrorCode,
): Promise<void> {
  let caught: unknown;
  let settled = false;
  try {
    await call();
    settled = true;
  } catch (error) {
    caught = error;
  }
  expect(settled, 'the call must fail, but it succeeded').toBe(false);
  expect(caught).toBeInstanceOf(VersionStoreError);
  expect(caught).toBeInstanceOf(Error);
  expect((caught as VersionStoreError).code).toBe(code);
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`no item at index ${index} (length ${items.length})`);
  }
  return item;
}

describe('VersionStore', () => {
  let storagePath: string;
  let tempRoot: string;
  let opened: VersionStore[];

  async function open(clock?: () => Date): Promise<VersionStore> {
    const store =
      clock === undefined
        ? await openVersionStore({ storagePath })
        : await openVersionStore({ storagePath, clock });
    opened.push(store);
    return store;
  }

  async function closeStore(store: VersionStore): Promise<void> {
    await store.close();
    opened = opened.filter((s) => s !== store);
  }

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-'));
    storagePath = path.join(tempRoot, 'store');
    opened = [];
  });

  afterEach(async () => {
    for (const store of opened) {
      try {
        await store.close();
      } catch {
        // cleanup only
      }
    }
    opened = [];
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('上書きの前の内容の保管', () => {
    it('F-001/AC-15 上書きの前の内容がバージョンとして残る', async () => {
      const store = await open();
      const a = encoder.encode('content A');
      const b = encoder.encode('content B (overwritten)');

      const recordA = await store.save('file-1', a);
      const recordB = await store.save('file-1', b);

      const versions = await store.list('file-1');
      expect(versions).toHaveLength(2);
      expect(at(versions, 0).versionId).toBe(recordA.versionId);
      expect(at(versions, 1).versionId).toBe(recordB.versionId);
      expect(recordA.versionId).not.toBe(recordB.versionId);

      const before = await store.read('file-1', at(versions, 0).versionId);
      expect(before).toBeInstanceOf(Uint8Array);
      expect(sameBytes(before, a)).toBe(true);

      const after = await store.read('file-1', at(versions, 1).versionId);
      expect(sameBytes(after, b)).toBe(true);
    });

    it('F-001/AC-15 3 回上書きしても、すべての更新前の内容が保管した順で残る', async () => {
      const store = await open();
      const contents = ['v1', 'v2', 'v3', 'v4'].map((text) => encoder.encode(text));
      for (const content of contents) {
        await store.save('file_multi', content);
      }

      const versions = await store.list('file_multi');
      expect(versions).toHaveLength(4);
      expect(new Set(versions.map((v) => v.versionId)).size).toBe(4);
      for (const [index, content] of contents.entries()) {
        const read = await store.read('file_multi', at(versions, index).versionId);
        expect(sameBytes(read, content)).toBe(true);
      }
    });

    it('F-001/AC-15 1 MiB の乱数の内容を上書きしても、更新前の内容がバイト単位で一致する', async () => {
      const store = await open();
      const a = new Uint8Array(randomBytes(1024 * 1024));
      const b = new Uint8Array(randomBytes(1024 * 1024));

      await store.save('big', a);
      await store.save('big', b);

      const versions = await store.list('big');
      expect(versions).toHaveLength(2);
      expect(at(versions, 0).size).toBe(1024 * 1024);
      const before = await store.read('big', at(versions, 0).versionId);
      expect(before.byteLength).toBe(a.byteLength);
      expect(sameBytes(before, a)).toBe(true);
      const after = await store.read('big', at(versions, 1).versionId);
      expect(sameBytes(after, b)).toBe(true);
    });

    it('F-001/AC-15 日本語を含む内容を上書きしても、更新前の内容が一致する', async () => {
      const store = await open();
      const a = encoder.encode('議事録 第1版\n改行と絵文字 🗂 を含む\r\n');
      const b = encoder.encode('議事録 第2版(修正済み)');

      await store.save('jp', a);
      await store.save('jp', b);

      const versions = await store.list('jp');
      expect(versions).toHaveLength(2);
      const before = await store.read('jp', at(versions, 0).versionId);
      expect(sameBytes(before, a)).toBe(true);
      expect(new TextDecoder().decode(before)).toBe('議事録 第1版\n改行と絵文字 🗂 を含む\r\n');
    });

    it('F-001/AC-15 空の内容(0 バイト)を上書きしても、更新前の空の内容がバージョンとして残る', async () => {
      const store = await open();
      const empty = new Uint8Array(0);
      const b = encoder.encode('no longer empty');

      await store.save('empty-first', empty);
      await store.save('empty-first', b);

      const versions = await store.list('empty-first');
      expect(versions).toHaveLength(2);
      expect(at(versions, 0).size).toBe(0);
      const before = await store.read('empty-first', at(versions, 0).versionId);
      expect(before).toBeInstanceOf(Uint8Array);
      expect(before.byteLength).toBe(0);
      const after = await store.read('empty-first', at(versions, 1).versionId);
      expect(sameBytes(after, b)).toBe(true);
    });

    it('F-001/AC-15 内容を空(0 バイト)で上書きしても、更新前の内容が残る', async () => {
      const store = await open();
      const a = encoder.encode('will be truncated');

      await store.save('to-empty', a);
      await store.save('to-empty', new Uint8Array(0));

      const versions = await store.list('to-empty');
      expect(versions).toHaveLength(2);
      const before = await store.read('to-empty', at(versions, 0).versionId);
      expect(sameBytes(before, a)).toBe(true);
      const after = await store.read('to-empty', at(versions, 1).versionId);
      expect(after.byteLength).toBe(0);
    });

    it('F-001/AC-15 開き直した後も、更新前の内容を読める', async () => {
      const first = await open();
      const a = encoder.encode('before reopen A');
      const b = encoder.encode('before reopen B');
      await first.save('persist', a);
      await first.save('persist', b);
      await closeStore(first);

      const second = await open();
      const versions = await second.list('persist');
      expect(versions).toHaveLength(2);
      const before = await second.read('persist', at(versions, 0).versionId);
      expect(sameBytes(before, a)).toBe(true);
    });

    it('F-001/AC-15 保管の記録は fileKey・バイト数・注入した時刻(ISO 8601 UTC)を持つ', async () => {
      const times = [new Date('2026-01-02T03:04:05.000Z'), new Date('2026-01-02T03:04:06.000Z')];
      let calls = 0;
      const store = await open(() => {
        const time = times[Math.min(calls, times.length - 1)] as Date;
        calls += 1;
        return new Date(time.getTime());
      });
      const a = encoder.encode('clock A');

      const record = await store.save('clocked', a);

      expect(record.fileKey).toBe('clocked');
      expect(record.size).toBe(a.byteLength);
      expect(record.versionId.length).toBeGreaterThan(0);
      expect(record.savedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
      expect(new Date(record.savedAt).getTime()).toBe(at(times, 0).getTime());

      const versions = await store.list('clocked');
      expect(versions).toHaveLength(1);
      expect(at(versions, 0)).toEqual(record);
    });

    it('F-001/AC-15 保管していないファイルの list は空の配列を返す', async () => {
      const store = await open();
      await store.save('exists', encoder.encode('x'));
      expect(await store.list('never-saved')).toEqual([]);
    });
  });

  describe('内容のハッシュの記録', () => {
    const cases: ReadonlyArray<readonly [string, () => Uint8Array]> = [
      ['ASCII の文字列', () => encoder.encode('hello filetto')],
      ['日本語を含む文字列', () => encoder.encode('版の内容のハッシュを記録する')],
      ['空の内容(0 バイト)', () => new Uint8Array(0)],
      ['1 MiB の乱数', () => new Uint8Array(randomBytes(1024 * 1024))],
    ];

    it.each(cases)(
      'F-001/AC-23 保管したバージョンに内容の SHA-256 が記録される: %s',
      async (_name, make) => {
        const store = await open();
        const content = make();
        const expected = sha256Hex(content);

        const record = await store.save('hashed', content);

        expect(record.contentHash).toMatch(/^[0-9a-f]{64}$/);
        expect(record.contentHash).toBe(expected);
        expect(record.size).toBe(content.byteLength);

        const versions = await store.list('hashed');
        expect(versions).toHaveLength(1);
        expect(at(versions, 0).contentHash).toBe(expected);
      },
    );

    it('F-001/AC-23 バージョンごとに、それぞれの内容のハッシュが記録される', async () => {
      const store = await open();
      const a = encoder.encode('hash target A');
      const b = encoder.encode('hash target B');

      await store.save('two-hashes', a);
      await store.save('two-hashes', b);

      const versions = await store.list('two-hashes');
      expect(versions.map((v) => v.contentHash)).toEqual([sha256Hex(a), sha256Hex(b)]);
      expect(sha256Hex(a)).not.toBe(sha256Hex(b));
    });

    it('F-001/AC-23 記録されたハッシュは、read で読んだ内容の SHA-256 と一致する', async () => {
      const store = await open();
      const record = await store.save('hash-read', new Uint8Array(randomBytes(4096)));
      const read = await store.read('hash-read', record.versionId);
      expect(sha256Hex(read)).toBe(record.contentHash);
    });

    it('F-001/AC-23 開き直した後も、list は記録したハッシュを返す', async () => {
      const first = await open();
      const a = encoder.encode('persisted hash A');
      const b = new Uint8Array(randomBytes(64 * 1024));
      const saved: VersionRecord[] = [await first.save('hash-persist', a), await first.save('hash-persist', b)];
      await closeStore(first);

      const second = await open();
      const versions = await second.list('hash-persist');
      expect(versions).toHaveLength(2);
      expect(versions.map((v) => v.contentHash)).toEqual([sha256Hex(a), sha256Hex(b)]);
      expect(versions.map((v) => v.versionId)).toEqual(saved.map((v) => v.versionId));
      expect(versions.map((v) => v.size)).toEqual([a.byteLength, b.byteLength]);
    });
  });

  describe('ファイルのすべてのバージョンの削除', () => {
    it('F-001/AC-7 指定したファイルのすべてのバージョンを消し、ほかのファイルには触れない(開き直した後も同じ)', async () => {
      const store = await open();
      const doomedA = encoder.encode('doomed A');
      const doomedB = encoder.encode('doomed B');
      const keptA = encoder.encode('kept A 残す内容');
      const keptB = new Uint8Array(randomBytes(8192));

      const doomed1 = await store.save('doomed', doomedA);
      const kept1 = await store.save('kept', keptA);
      const doomed2 = await store.save('doomed', doomedB);
      const kept2 = await store.save('kept', keptB);
      expect(await store.list('doomed')).toHaveLength(2);
      expect(await store.list('kept')).toHaveLength(2);

      const deleted = await store.deleteAll('doomed');
      expect(deleted).toBe(2);

      const check = async (target: VersionStore): Promise<void> => {
        expect(await target.list('doomed')).toEqual([]);
        await expectStoreError(() => target.read('doomed', doomed1.versionId), 'not-found');
        await expectStoreError(() => target.read('doomed', doomed2.versionId), 'not-found');

        const kept = await target.list('kept');
        expect(kept).toHaveLength(2);
        expect(kept.map((v) => v.versionId)).toEqual([kept1.versionId, kept2.versionId]);
        expect(kept.map((v) => v.contentHash)).toEqual([sha256Hex(keptA), sha256Hex(keptB)]);
        expect(sameBytes(await target.read('kept', kept1.versionId), keptA)).toBe(true);
        expect(sameBytes(await target.read('kept', kept2.versionId), keptB)).toBe(true);
      };

      await check(store);
      await closeStore(store);

      const reopened = await open();
      await check(reopened);
    });

    it('F-001/AC-7 すべて消した後にもう一度 deleteAll を呼ぶと 0 を返す', async () => {
      const store = await open();
      await store.save('twice', encoder.encode('1'));
      await store.save('twice', encoder.encode('2'));
      await store.save('twice', encoder.encode('3'));

      expect(await store.deleteAll('twice')).toBe(3);
      expect(await store.deleteAll('twice')).toBe(0);
      expect(await store.list('twice')).toEqual([]);
    });

    it('F-001/AC-7 保管していないファイルの deleteAll は 0 を返し、ほかのファイルに触れない', async () => {
      const store = await open();
      const content = encoder.encode('untouched');
      const record = await store.save('other', content);

      expect(await store.deleteAll('never-saved')).toBe(0);

      const versions = await store.list('other');
      expect(versions).toHaveLength(1);
      expect(sameBytes(await store.read('other', record.versionId), content)).toBe(true);
    });

    it('F-001/AC-7 何も保管していない保管領域でも deleteAll は 0 を返す', async () => {
      const store = await open();
      expect(await store.deleteAll('nothing')).toBe(0);
    });
  });

  describe('境界の外へ出る失敗', () => {
    it('F-001/AC-17 無いバージョンの read は VersionStoreError(not-found)', async () => {
      const store = await open();
      const record = await store.save('has-one', encoder.encode('only one'));
      await expectStoreError(
        () => store.read('has-one', `${record.versionId}-missing`),
        'not-found',
      );
    });

    it('F-001/AC-17 無いファイルの read は VersionStoreError(not-found)', async () => {
      const store = await open();
      const record = await store.save('has-one', encoder.encode('only one'));
      await expectStoreError(() => store.read('no-such-file', record.versionId), 'not-found');
    });

    it('F-001/AC-17 ほかのファイルの versionId では読めない(not-found か、そのファイル自身の内容だけ)', async () => {
      const store = await open();
      const mine = encoder.encode('mine');
      const theirs = encoder.encode('theirs');
      await store.save('owner-a', mine);
      await store.save('owner-b', encoder.encode('filler'));
      const other = await store.save('owner-b', theirs);

      // versionId is unique only within a file, so the same id may exist in owner-a.
      const ownIds = (await store.list('owner-a')).map((v) => v.versionId);
      if (ownIds.includes(other.versionId)) {
        expect(sameBytes(await store.read('owner-a', other.versionId), theirs)).toBe(false);
      } else {
        await expectStoreError(() => store.read('owner-a', other.versionId), 'not-found');
      }
    });

    const invalidKeys: ReadonlyArray<readonly [string, string]> = [
      ['空文字', ''],
      ['スラッシュを含む', 'a/b'],
      ['バックスラッシュを含む', 'a\\b'],
      ['..', '..'],
      ['.. で上へ出る', '../escape'],
      ['ドットを含む', 'file.txt'],
      ['空白を含む', 'a b'],
      ['空白だけ', ' '],
      ['改行を含む', 'a\nb'],
      ['日本語', 'ファイル'],
      ['コロンを含む', 'C:'],
      ['NUL を含む', 'a\u0000b'],
      ['129 文字', 'a'.repeat(129)],
    ];

    it.each(invalidKeys)(
      'F-001/AC-17 不正な fileKey の save は VersionStoreError(invalid-key): %s',
      async (_name, key) => {
        const store = await open();
        await expectStoreError(() => store.save(key, encoder.encode('x')), 'invalid-key');
      },
    );

    it.each(invalidKeys)(
      'F-001/AC-17 不正な fileKey の list は VersionStoreError(invalid-key): %s',
      async (_name, key) => {
        const store = await open();
        await expectStoreError(() => store.list(key), 'invalid-key');
      },
    );

    it.each(invalidKeys)(
      'F-001/AC-17 不正な fileKey の read は VersionStoreError(invalid-key): %s',
      async (_name, key) => {
        const store = await open();
        const record = await store.save('valid', encoder.encode('x'));
        await expectStoreError(() => store.read(key, record.versionId), 'invalid-key');
      },
    );

    it.each(invalidKeys)(
      'F-001/AC-17 不正な fileKey の deleteAll は VersionStoreError(invalid-key): %s',
      async (_name, key) => {
        const store = await open();
        await expectStoreError(() => store.deleteAll(key), 'invalid-key');
      },
    );

    it('F-001/AC-17 不正な fileKey の呼び出しは、保管済みのバージョンを変えない', async () => {
      const store = await open();
      const content = encoder.encode('stays');
      const record = await store.save('stays', content);

      await expectStoreError(() => store.save('../stays', encoder.encode('x')), 'invalid-key');
      await expectStoreError(() => store.deleteAll('stays/'), 'invalid-key');

      const versions = await store.list('stays');
      expect(versions).toHaveLength(1);
      expect(sameBytes(await store.read('stays', record.versionId), content)).toBe(true);
    });

    it('F-001/AC-17 使える文字すべてと 1 文字・128 文字の fileKey は受け付ける', async () => {
      const store = await open();
      const keys = ['a', 'Z', '0', '_', '-', 'AZaz09_-', 'a'.repeat(128)];
      for (const key of keys) {
        const content = encoder.encode(`content of ${key.length}:${key.slice(0, 8)}`);
        const record = await store.save(key, content);
        expect(record.fileKey).toBe(key);
        const versions = await store.list(key);
        expect(versions).toHaveLength(1);
        expect(sameBytes(await store.read(key, record.versionId), content)).toBe(true);
      }
    });

    it('F-001/AC-17 大文字と小文字だけが違う fileKey は別のファイルとして扱う', async () => {
      const store = await open();
      const lower = encoder.encode('lower');
      const upper = encoder.encode('UPPER');
      const lowerRecord = await store.save('casekey', lower);
      const upperRecord = await store.save('CASEKEY', upper);

      expect(await store.list('casekey')).toHaveLength(1);
      expect(await store.list('CASEKEY')).toHaveLength(1);
      expect(sameBytes(await store.read('casekey', lowerRecord.versionId), lower)).toBe(true);
      expect(sameBytes(await store.read('CASEKEY', upperRecord.versionId), upper)).toBe(true);

      expect(await store.deleteAll('casekey')).toBe(1);
      expect(await store.list('CASEKEY')).toHaveLength(1);
      expect(sameBytes(await store.read('CASEKEY', upperRecord.versionId), upper)).toBe(true);
    });
  });
});
