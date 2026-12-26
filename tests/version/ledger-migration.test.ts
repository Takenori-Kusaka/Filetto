import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VersionStoreError, openVersionStore } from '../../src/version/index.js';
import type {
  VerificationReport,
  VersionRecord,
  VersionStore,
  VersionStoreErrorCode,
} from '../../src/version/index.js';

const encoder = new TextEncoder();

function sha256Hex(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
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

/** Only the promised fields of a record, so that comparisons do not depend on anything else. */
function fields(record: VersionRecord): VersionRecord {
  return {
    versionId: record.versionId,
    fileKey: record.fileKey,
    contentHash: record.contentHash,
    size: record.size,
    savedAt: record.savedAt,
  };
}

/** A clock that returns 2026-12-10T00:00:00.000Z, then one second later on each call. */
function steppingClock(): () => Date {
  let tick = 0;
  return () => {
    const now = new Date(Date.UTC(2026, 11, 10, 0, 0, tick));
    tick += 1;
    return now;
  };
}

interface LegacySave {
  readonly fileKey: string;
  readonly versionId: string;
  readonly contentHash: string;
  readonly size: number;
  readonly savedAt: string;
  readonly revision: string;
}

/** One `save` line of the previous ledger format. */
function saveLine(entry: LegacySave): string {
  return JSON.stringify({
    op: 'save',
    fileKey: entry.fileKey,
    versionId: entry.versionId,
    contentHash: entry.contentHash,
    size: entry.size,
    savedAt: entry.savedAt,
    revision: entry.revision,
    address: `${entry.contentHash}-${entry.revision}`,
  });
}

/** One `delete` line of the previous ledger format. */
function deleteLine(fileKey: string, deletedAt: string): string {
  return JSON.stringify({ op: 'delete', fileKey, deletedAt });
}

function legacySave(fileKey: string, n: number, text: string): LegacySave {
  const content = encoder.encode(text);
  return {
    fileKey,
    versionId: `v${n}`,
    contentHash: sha256Hex(content),
    size: content.length,
    savedAt: `2026-12-0${n}T00:00:00.000Z`,
    revision: String(n),
  };
}

function recordOf(entry: LegacySave): VersionRecord {
  return {
    versionId: entry.versionId,
    fileKey: entry.fileKey,
    contentHash: entry.contentHash,
    size: entry.size,
    savedAt: entry.savedAt,
  };
}

const REPORT_1: VerificationReport = {
  startedAt: '2026-12-01T00:00:00.000Z',
  checked: 2,
  corrupted: [{ fileKey: 'docs-a', versionId: 'v1', reason: 'hash-mismatch' }],
  removedTemporary: ['repo/x.~loretemp'],
};

const REPORT_2: VerificationReport = {
  startedAt: '2026-12-02T00:00:00.000Z',
  checked: 3,
  corrupted: [],
  removedTemporary: [],
};

describe('台帳のデータベースへの移行(VersionStore)', { timeout: 120_000 }, () => {
  let storagePath: string;
  let tempRoot: string;
  let opened: VersionStore[];

  const dbFile = (): string => path.join(storagePath, 'filetto.db');
  const ledgerFile = (): string => path.join(storagePath, 'ledger.jsonl');
  const verificationFile = (): string => path.join(storagePath, 'verification.jsonl');
  const importedLedgerFile = (): string => path.join(storagePath, 'ledger.jsonl.imported');
  const importedVerificationFile = (): string =>
    path.join(storagePath, 'verification.jsonl.imported');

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

  /**
   * A storage area as the previous format left it: created by the store, without the database.
   * The JSONL files are then written by each test before the store is opened again.
   */
  async function prepareLegacyStorage(): Promise<void> {
    const store = await open();
    await closeStore(store);
    for (const name of fs.readdirSync(storagePath)) {
      if (name === 'filetto.db' || name.startsWith('filetto.db-')) {
        fs.rmSync(path.join(storagePath, name), { recursive: true, force: true });
      }
    }
  }

  function writeLines(file: string, lines: readonly string[]): void {
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  }

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-migration-'));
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

  describe('新しい保管領域', () => {
    it('[10] save の後 filetto.db が在り、ledger.jsonl は作られない', async () => {
      const store = await open();
      await store.save('docs-a', encoder.encode('content A'));

      expect(fs.existsSync(dbFile())).toBe(true);
      expect(fs.statSync(dbFile()).isFile()).toBe(true);
      expect(fs.existsSync(ledgerFile())).toBe(false);

      await closeStore(store);
      expect(fs.existsSync(dbFile())).toBe(true);
      expect(fs.existsSync(ledgerFile())).toBe(false);
    });

    it('[10] verify の後も verification.jsonl は作られない', async () => {
      const store = await open();
      await store.save('docs-a', encoder.encode('content A'));
      await store.verify();

      expect(fs.existsSync(verificationFile())).toBe(false);
      expect(fs.existsSync(ledgerFile())).toBe(false);

      await closeStore(store);
      expect(fs.existsSync(verificationFile())).toBe(false);
      expect(fs.existsSync(ledgerFile())).toBe(false);
    });

    it('[11] save の結果は、開き直した後も list から同じ内容・同じ順で読める', async () => {
      const a1 = encoder.encode('content A1');
      const a2 = encoder.encode('content A2 longer');
      const b1 = encoder.encode('content B1');

      const first = await open(steppingClock());
      const savedA1 = await first.save('docs-a', a1);
      const savedB1 = await first.save('docs-b', b1);
      const savedA2 = await first.save('docs-a', a2);
      await closeStore(first);

      const second = await open();
      const listA = (await second.list('docs-a')).map(fields);
      const listB = (await second.list('docs-b')).map(fields);

      expect(listA).toEqual([fields(savedA1), fields(savedA2)]);
      expect(listB).toEqual([fields(savedB1)]);
      expect(listA).toEqual([
        {
          versionId: savedA1.versionId,
          fileKey: 'docs-a',
          contentHash: sha256Hex(a1),
          size: a1.length,
          savedAt: '2026-12-10T00:00:00.000Z',
        },
        {
          versionId: savedA2.versionId,
          fileKey: 'docs-a',
          contentHash: sha256Hex(a2),
          size: a2.length,
          savedAt: '2026-12-10T00:00:02.000Z',
        },
      ]);
      expect(listA[0]?.versionId).not.toBe(listA[1]?.versionId);
    });

    it('[11] verify の結果は、開き直した後も verificationLog から同じ内容・同じ順で読める', async () => {
      const first = await open();
      await first.save('docs-a', encoder.encode('content A'));
      const report1 = await first.verify();
      await first.save('docs-a', encoder.encode('content A2'));
      const report2 = await first.verify();
      expect(await first.verificationLog()).toEqual([report1, report2]);
      await closeStore(first);

      const second = await open();
      expect(await second.verificationLog()).toEqual([report1, report2]);
    });

    it('[12] deleteAll の後に開き直しても list は空で、次の save は番号の続きになる', async () => {
      const first = await open();
      const v1 = await first.save('docs-a', encoder.encode('one'));
      const v2 = await first.save('docs-a', encoder.encode('two'));
      await first.save('docs-b', encoder.encode('other'));
      expect(v1.versionId).toBe('v1');
      expect(v2.versionId).toBe('v2');
      expect(await first.deleteAll('docs-a')).toBe(2);
      await closeStore(first);

      const second = await open();
      expect(await second.list('docs-a')).toEqual([]);
      expect(await second.list('docs-b')).toHaveLength(1);

      const v3 = await second.save('docs-a', encoder.encode('three'));
      expect(v3.versionId).toBe('v3');
      expect((await second.list('docs-a')).map((r) => r.versionId)).toEqual(['v3']);
    });
  });

  describe('以前の形式の取り込み', () => {
    it('[13] 以前の形式の台帳を取り込み、list が保管の行を古い順に返す', async () => {
      await prepareLegacyStorage();
      const a1 = legacySave('docs-a', 1, 'a-1');
      const a2 = legacySave('docs-a', 2, 'a-22');
      const b1 = legacySave('docs-b', 1, 'b-1');
      writeLines(ledgerFile(), [saveLine(a1), saveLine(b1), saveLine(a2)]);

      const store = await open();
      expect((await store.list('docs-a')).map(fields)).toEqual([recordOf(a1), recordOf(a2)]);
      expect((await store.list('docs-b')).map(fields)).toEqual([recordOf(b1)]);
      expect(await store.list('docs-none')).toEqual([]);
    });

    it('[13] delete の行は、それより前のその fileKey の保管の行を無効にし、番号は戻さない', async () => {
      await prepareLegacyStorage();
      const a1 = legacySave('docs-a', 1, 'a-1');
      const a2 = legacySave('docs-a', 2, 'a-22');
      const a3 = legacySave('docs-a', 3, 'a-333');
      const b1 = legacySave('docs-b', 1, 'b-1');
      writeLines(ledgerFile(), [
        saveLine(a1),
        saveLine(b1),
        saveLine(a2),
        deleteLine('docs-a', '2026-12-02T12:00:00.000Z'),
        saveLine(a3),
      ]);

      const store = await open(steppingClock());
      expect((await store.list('docs-a')).map(fields)).toEqual([recordOf(a3)]);
      // The delete of docs-a does not touch docs-b.
      expect((await store.list('docs-b')).map(fields)).toEqual([recordOf(b1)]);

      const content = encoder.encode('a-4444');
      const saved = await store.save('docs-a', content);
      expect(saved.versionId).toBe('v4');
      expect((await store.list('docs-a')).map(fields)).toEqual([
        recordOf(a3),
        {
          versionId: 'v4',
          fileKey: 'docs-a',
          contentHash: sha256Hex(content),
          size: content.length,
          savedAt: '2026-12-10T00:00:00.000Z',
        },
      ]);

      const savedB = await store.save('docs-b', encoder.encode('b-22'));
      expect(savedB.versionId).toBe('v2');
    });

    it('[13] delete の行だけが残る fileKey は list が空で、次の save は番号の続きになる', async () => {
      await prepareLegacyStorage();
      writeLines(ledgerFile(), [
        saveLine(legacySave('docs-a', 1, 'a-1')),
        saveLine(legacySave('docs-a', 2, 'a-22')),
        deleteLine('docs-a', '2026-12-02T12:00:00.000Z'),
      ]);

      const store = await open();
      expect(await store.list('docs-a')).toEqual([]);
      const saved = await store.save('docs-a', encoder.encode('a-333'));
      expect(saved.versionId).toBe('v3');
    });

    it('[13] 空行は無視する', async () => {
      await prepareLegacyStorage();
      const a1 = legacySave('docs-a', 1, 'a-1');
      const a2 = legacySave('docs-a', 2, 'a-22');
      fs.writeFileSync(ledgerFile(), `\n${saveLine(a1)}\n\n\n${saveLine(a2)}\n\n`, 'utf8');

      const store = await open();
      expect((await store.list('docs-a')).map(fields)).toEqual([recordOf(a1), recordOf(a2)]);
      const saved = await store.save('docs-a', encoder.encode('a-333'));
      expect(saved.versionId).toBe('v3');
    });

    it('[14] 以前の形式の検証の記録を取り込み、verificationLog が古い順に返す', async () => {
      await prepareLegacyStorage();
      writeLines(verificationFile(), [JSON.stringify(REPORT_1), JSON.stringify(REPORT_2)]);

      const store = await open();
      expect(await store.verificationLog()).toEqual([REPORT_1, REPORT_2]);
    });

    it('[14] 取り込みの後の verify の結果は末尾に足される', async () => {
      await prepareLegacyStorage();
      writeLines(verificationFile(), [JSON.stringify(REPORT_1), JSON.stringify(REPORT_2)]);

      const first = await open();
      const report = await first.verify();
      expect(await first.verificationLog()).toEqual([REPORT_1, REPORT_2, report]);
      await closeStore(first);

      const second = await open();
      expect(await second.verificationLog()).toEqual([REPORT_1, REPORT_2, report]);
    });

    it('[15] 取り込みの後、元のファイルは .imported という名前に変わる', async () => {
      await prepareLegacyStorage();
      const ledgerText = `${saveLine(legacySave('docs-a', 1, 'a-1'))}\n`;
      const verificationText = `${JSON.stringify(REPORT_1)}\n`;
      fs.writeFileSync(ledgerFile(), ledgerText, 'utf8');
      fs.writeFileSync(verificationFile(), verificationText, 'utf8');

      const store = await open();

      expect(fs.existsSync(ledgerFile())).toBe(false);
      expect(fs.existsSync(verificationFile())).toBe(false);
      expect(fs.existsSync(importedLedgerFile())).toBe(true);
      expect(fs.existsSync(importedVerificationFile())).toBe(true);
      // "The name changes": the content is the original one.
      expect(fs.readFileSync(importedLedgerFile(), 'utf8')).toBe(ledgerText);
      expect(fs.readFileSync(importedVerificationFile(), 'utf8')).toBe(verificationText);

      await closeStore(store);
      expect(fs.existsSync(ledgerFile())).toBe(false);
      expect(fs.existsSync(verificationFile())).toBe(false);
    });

    it('[15] 片方だけが在るときは、在るほうだけが .imported になる', async () => {
      await prepareLegacyStorage();
      writeLines(ledgerFile(), [saveLine(legacySave('docs-a', 1, 'a-1'))]);

      await open();

      expect(fs.existsSync(ledgerFile())).toBe(false);
      expect(fs.existsSync(importedLedgerFile())).toBe(true);
      expect(fs.existsSync(verificationFile())).toBe(false);
    });

    it('[15] 閉じて開き直しても二重に取り込まれない', async () => {
      await prepareLegacyStorage();
      writeLines(ledgerFile(), [
        saveLine(legacySave('docs-a', 1, 'a-1')),
        saveLine(legacySave('docs-a', 2, 'a-22')),
      ]);
      writeLines(verificationFile(), [JSON.stringify(REPORT_1), JSON.stringify(REPORT_2)]);

      const first = await open();
      const listed = (await first.list('docs-a')).map(fields);
      expect(listed).toHaveLength(2);
      expect(await first.verificationLog()).toHaveLength(2);
      await closeStore(first);

      const second = await open();
      expect((await second.list('docs-a')).map(fields)).toEqual(listed);
      expect(await second.verificationLog()).toEqual([REPORT_1, REPORT_2]);
      await closeStore(second);

      const third = await open();
      expect(await third.list('docs-a')).toHaveLength(2);
      expect(await third.verificationLog()).toHaveLength(2);
    });

    it('[15] .imported を ledger.jsonl という名前へ戻して開き直しても、二重に取り込まれない', async () => {
      await prepareLegacyStorage();
      const a1 = legacySave('docs-a', 1, 'a-1');
      const a2 = legacySave('docs-a', 2, 'a-22');
      writeLines(ledgerFile(), [saveLine(a1), saveLine(a2)]);
      writeLines(verificationFile(), [JSON.stringify(REPORT_1)]);

      const first = await open();
      expect(await first.list('docs-a')).toHaveLength(2);
      await closeStore(first);

      fs.renameSync(importedLedgerFile(), ledgerFile());

      const second = await open();
      expect((await second.list('docs-a')).map(fields)).toEqual([recordOf(a1), recordOf(a2)]);
      expect(await second.verificationLog()).toEqual([REPORT_1]);
      // A second import would have counted four save lines.
      const saved = await second.save('docs-a', encoder.encode('a-333'));
      expect(saved.versionId).toBe('v3');
    });

    it('[16] JSON として読めない行があれば unavailable で失敗し、ledger.jsonl は残る', async () => {
      await prepareLegacyStorage();
      const text = `${saveLine(legacySave('docs-a', 1, 'a-1'))}\n{"op":"save","fileKey":\n${saveLine(
        legacySave('docs-a', 2, 'a-22'),
      )}\n`;
      fs.writeFileSync(ledgerFile(), text, 'utf8');

      await expectStoreError(() => open(), 'unavailable');

      expect(fs.existsSync(ledgerFile())).toBe(true);
      expect(fs.readFileSync(ledgerFile(), 'utf8')).toBe(text);
      expect(fs.existsSync(importedLedgerFile())).toBe(false);
    });

    it('[16] 行を直してからもう一度開けば取り込め、半端な行が残って二重にならない', async () => {
      await prepareLegacyStorage();
      const a1 = legacySave('docs-a', 1, 'a-1');
      const a2 = legacySave('docs-a', 2, 'a-22');
      const a3 = legacySave('docs-a', 3, 'a-333');
      fs.writeFileSync(
        ledgerFile(),
        `${saveLine(a1)}\n${saveLine(a2)}\nnot json at all\n${saveLine(a3)}\n`,
        'utf8',
      );

      await expectStoreError(() => open(), 'unavailable');
      // Failing twice must not leave anything behind either.
      await expectStoreError(() => open(), 'unavailable');

      writeLines(ledgerFile(), [saveLine(a1), saveLine(a2), saveLine(a3)]);

      const store = await open();
      expect((await store.list('docs-a')).map(fields)).toEqual([
        recordOf(a1),
        recordOf(a2),
        recordOf(a3),
      ]);
      const saved = await store.save('docs-a', encoder.encode('a-4444'));
      expect(saved.versionId).toBe('v4');
      expect(fs.existsSync(ledgerFile())).toBe(false);
      expect(fs.existsSync(importedLedgerFile())).toBe(true);
    });
  });

  describe('データベースを開けないとき', () => {
    it('[17] filetto.db がディレクトリなら unavailable', async () => {
      fs.mkdirSync(dbFile(), { recursive: true });
      await expectStoreError(() => open(), 'unavailable');
    });

    it('[17] 保管領域を作った後で filetto.db がディレクトリになっていても unavailable', async () => {
      await prepareLegacyStorage();
      fs.mkdirSync(dbFile());
      await expectStoreError(() => open(), 'unavailable');
    });
  });
});
