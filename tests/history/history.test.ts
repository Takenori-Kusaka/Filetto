import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openHistory } from '../../src/history/index.js';
import type { History, OperationRecord } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { openTrash } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

const A_CONTENT = 'content of docs/a.txt \u2014 zzq-8\n';
const B_CONTENT = 'content of docs/b.txt\n';

/** Every directory and file below `root` (relative path, '/' separated) with the hash of each file. */
function snapshot(root: string): string[] {
  const lines: string[] = [];
  function walk(directory: string, prefix: string): void {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
      const absolute = path.join(directory, dirent.name);
      if (dirent.isDirectory()) {
        lines.push(`dir  ${relative}`);
        walk(absolute, relative);
      } else {
        lines.push(`file ${relative} ${createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')}`);
      }
    }
  }
  walk(root, '');
  return lines.sort();
}

/** The call must reject (or throw); returns what was thrown. */
async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must fail, but it succeeded');
}

describe('操作履歴(openHistory)', () => {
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
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-history-')));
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

  describe('[1] record と list', () => {
    it('Task-8 record は OperationRecord を返す: at は clock の値の ISO 文字列、seq は 1 から', () => {
      const history = openHistory({ ledger: newLedger(), clock });
      now = new Date('2026-03-01T10:20:30.456Z');

      const record = history.record({ kind: 'rename', pathBefore: 'docs/a.txt', pathAfter: 'docs/b.txt', via: 'rest' });

      expect(record).toMatchObject({
        seq: 1,
        at: '2026-03-01T10:20:30.456Z',
        kind: 'rename',
        pathBefore: 'docs/a.txt',
        pathAfter: 'docs/b.txt',
        via: 'rest',
      });
    });

    it('Task-8 seq は 1 ずつ増える', () => {
      const history = openHistory({ ledger: newLedger(), clock });

      const first = history.record({ kind: 'delete', pathBefore: 'docs/a.txt', via: 'rest' });
      const second = history.record({ kind: 'restore', pathBefore: 'docs/a.txt', pathAfter: 'docs/a.txt', via: 'mcp' });
      const third = history.record({ kind: 'move', pathBefore: 'docs/a.txt', pathAfter: 'archive/a.txt', via: 'rest' });

      expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
    });

    it('Task-8 pathAfter を省くと null', () => {
      const history = openHistory({ ledger: newLedger(), clock });

      const record = history.record({ kind: 'delete', pathBefore: 'docs/a.txt', via: 'rest' });

      expect(record.pathAfter).toBeNull();
      expect(history.list()[0]?.pathAfter).toBeNull();
    });

    it('Task-8 list は新しい順(seq の大きい順)に返す', () => {
      const history = openHistory({ ledger: newLedger(), clock });
      now = new Date('2026-03-01T00:00:00.000Z');
      history.record({ kind: 'rename', pathBefore: 'docs/a.txt', pathAfter: 'docs/c.txt', via: 'rest' });
      now = new Date('2026-03-01T00:00:10.000Z');
      history.record({ kind: 'move', pathBefore: 'docs/c.txt', pathAfter: 'archive/c.txt', via: 'mcp' });
      now = new Date('2026-03-01T00:00:20.000Z');
      history.record({ kind: 'delete', pathBefore: 'archive/c.txt', via: 'rest' });

      const records = history.list();

      expect(records.map((record) => record.seq)).toEqual([3, 2, 1]);
      expect(records[0]).toMatchObject({
        at: '2026-03-01T00:00:20.000Z',
        kind: 'delete',
        pathBefore: 'archive/c.txt',
        pathAfter: null,
        via: 'rest',
      });
      expect(records[1]).toMatchObject({
        at: '2026-03-01T00:00:10.000Z',
        kind: 'move',
        pathBefore: 'docs/c.txt',
        pathAfter: 'archive/c.txt',
        via: 'mcp',
      });
      expect(records[2]).toMatchObject({
        at: '2026-03-01T00:00:00.000Z',
        kind: 'rename',
        pathBefore: 'docs/a.txt',
        pathAfter: 'docs/c.txt',
        via: 'rest',
      });
    });
  });

  describe('[2] 台帳に残る', () => {
    it('Task-8 台帳を閉じて開き直し、openHistory をやり直しても同じ記録が返り、次の seq は続きの番号', () => {
      const firstLedger = newLedger();
      const first = openHistory({ ledger: firstLedger, clock });
      first.record({ kind: 'rename', pathBefore: 'docs/a.txt', pathAfter: 'docs/c.txt', via: 'rest' });
      now = new Date('2026-03-01T00:00:10.000Z');
      first.record({ kind: 'delete', pathBefore: 'docs/c.txt', via: 'mcp' });
      const before: OperationRecord[] = first.list().map((record) => ({ ...record }));
      expect(before).toHaveLength(2);
      firstLedger.close();

      const second = openHistory({ ledger: newLedger(), clock });

      expect(second.list().map((record) => ({ ...record }))).toEqual(before);
      const next = second.record({ kind: 'restore', pathBefore: 'docs/c.txt', pathAfter: 'docs/c.txt', via: 'rest' });
      expect(next.seq).toBe(3);
      expect(second.list().map((record) => record.seq)).toEqual([3, 2, 1]);
    });
  });

  describe('[3] limit', () => {
    it('Task-8 list({ limit: 2 }) は新しい 2 件だけを返す', () => {
      const history = openHistory({ ledger: newLedger(), clock });
      for (let index = 1; index <= 5; index += 1) {
        history.record({ kind: 'delete', pathBefore: `docs/file-${String(index)}.txt`, via: 'rest' });
      }

      const records = history.list({ limit: 2 });

      expect(records.map((record) => record.seq)).toEqual([5, 4]);
      expect(records.map((record) => record.pathBefore)).toEqual(['docs/file-5.txt', 'docs/file-4.txt']);
    });

    it('Task-8 limit を省くと最大 100 件: 101 件記録すると 100 件が返り、最も古い 1 件が含まれない', () => {
      const history = openHistory({ ledger: newLedger(), clock });
      for (let index = 1; index <= 101; index += 1) {
        history.record({ kind: 'delete', pathBefore: `docs/file-${String(index)}.txt`, via: 'rest' });
      }

      const records = history.list();

      expect(records).toHaveLength(100);
      expect(records[0]?.seq).toBe(101);
      expect(records[99]?.seq).toBe(2);
      expect(records.map((record) => record.seq)).not.toContain(1);
      expect(records.map((record) => record.pathBefore)).not.toContain('docs/file-1.txt');
    });
  });

  describe('[4] パスの区切り', () => {
    it("Task-8 pathBefore: 'docs\\\\a.txt' を渡すと 'docs/a.txt' として返る(record の戻り値も list も)", () => {
      const history = openHistory({ ledger: newLedger(), clock });

      const record = history.record({ kind: 'delete', pathBefore: 'docs\\a.txt', via: 'rest' });

      expect(record.pathBefore).toBe('docs/a.txt');
      expect(history.list()[0]?.pathBefore).toBe('docs/a.txt');
    });
  });

  describe('[5] 記録を消す・書き換える操作を公開しない', () => {
    it('Task-8 History の公開のメンバー(関数)は record と list だけ', () => {
      const history = openHistory({ ledger: newLedger(), clock });
      const names = new Set<string>(Object.keys(history));
      let prototype: unknown = Object.getPrototypeOf(history);
      while (prototype !== null && prototype !== undefined && prototype !== Object.prototype) {
        for (const name of Object.getOwnPropertyNames(prototype)) {
          if (name !== 'constructor') names.add(name);
        }
        prototype = Object.getPrototypeOf(prototype);
      }

      const functions = [...names]
        .filter((name) => typeof (history as unknown as Record<string, unknown>)[name] === 'function')
        .sort();

      expect(functions).toEqual(['list', 'record']);
    });
  });

  describe('削除と復元の記録(openTrash({ …, history }))', () => {
    interface Opened {
      readonly trash: Trash;
      readonly history: History;
    }

    async function open(): Promise<Opened> {
      const ledger = newLedger();
      const history = openHistory({ ledger, clock });
      const source = await openSourceRoot(sourceDir);
      const trash = await openTrash({ source, trashPath: trashDir, ledger, clock, history });
      return { trash, history };
    }

    describe('[18] 削除の記録', () => {
      it("Task-8 監査ログ: moveToTrash('docs/a.txt') で、kind: 'delete'・pathBefore・pathAfter: null・via: 'rest' が記録される", async () => {
        const { trash, history } = await open();
        now = new Date('2026-03-01T10:20:30.456Z');

        await trash.moveToTrash('docs/a.txt');

        const records = history.list();
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
          at: '2026-03-01T10:20:30.456Z',
          kind: 'delete',
          pathBefore: 'docs/a.txt',
          pathAfter: null,
          via: 'rest',
        });
      });

      it("Task-8 監査ログ: moveToTrash('docs/a.txt', { via: 'mcp' }) なら via: 'mcp'", async () => {
        const { trash, history } = await open();

        await trash.moveToTrash('docs/a.txt', { via: 'mcp' });

        const records = history.list();
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({ kind: 'delete', pathBefore: 'docs/a.txt', pathAfter: null, via: 'mcp' });
      });
    });

    describe('[19] 復元の記録', () => {
      it("Task-8 監査ログ: restore(id) で、kind: 'restore'・pathBefore: 'docs/a.txt'・pathAfter: 'docs/a.txt' が記録される", async () => {
        const { trash, history } = await open();
        const item = await trash.moveToTrash('docs/a.txt');
        now = new Date('2026-03-02T00:00:00.000Z');

        await trash.restore(item.id);

        const records = history.list();
        expect(records).toHaveLength(2);
        expect(records[0]).toMatchObject({
          at: '2026-03-02T00:00:00.000Z',
          kind: 'restore',
          pathBefore: 'docs/a.txt',
          pathAfter: 'docs/a.txt',
          via: 'rest',
        });
        expect(records[1]).toMatchObject({ kind: 'delete', pathBefore: 'docs/a.txt' });
      });

      it("Task-8 監査ログ: restore(id, { via: 'mcp' }) なら via: 'mcp'", async () => {
        const { trash, history } = await open();
        const item = await trash.moveToTrash('docs/a.txt');

        await trash.restore(item.id, { via: 'mcp' });

        expect(history.list()[0]).toMatchObject({
          kind: 'restore',
          pathBefore: 'docs/a.txt',
          pathAfter: 'docs/a.txt',
          via: 'mcp',
        });
      });
    });

    describe('[20] 失敗した操作と、history を渡さない openTrash', () => {
      it('Task-8 存在しないパスの削除は記録されない', async () => {
        const { trash, history } = await open();

        await rejection(() => trash.moveToTrash('docs/no-such-file.txt'));

        expect(history.list()).toHaveLength(0);
      });

      it('Task-8 復元先の衝突で失敗した復元は記録されない', async () => {
        const { trash, history } = await open();
        const item = await trash.moveToTrash('docs/a.txt');
        fs.writeFileSync(sourceFile('docs/a.txt'), 'occupant\n');
        expect(history.list()).toHaveLength(1);

        await rejection(() => trash.restore(item.id));

        const records = history.list();
        expect(records).toHaveLength(1);
        expect(records[0]?.kind).toBe('delete');
      });

      it('Task-8 ゴミ箱に無い id の復元は記録されない', async () => {
        const { trash, history } = await open();

        await rejection(() => trash.restore('no-such-item-zzq'));

        expect(history.list()).toHaveLength(0);
      });

      it('Task-8 history を渡さない openTrash は今までどおり動き、操作履歴に記録は増えない', async () => {
        const ledger = newLedger();
        const history = openHistory({ ledger, clock });
        const source = await openSourceRoot(sourceDir);
        const trash = await openTrash({ source, trashPath: trashDir, ledger, clock });
        const before = snapshot(sourceDir);

        const item = await trash.moveToTrash('docs/a.txt');

        expect(item.originalPath).toBe('docs/a.txt');
        expect(fs.existsSync(sourceFile('docs/a.txt'))).toBe(false);
        expect((await trash.list()).map((entry) => entry.id)).toEqual([item.id]);

        const restored = await trash.restore(item.id);

        expect(restored.originalPath).toBe('docs/a.txt');
        expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(A_CONTENT);
        expect(snapshot(sourceDir)).toEqual(before);
        expect(await trash.list()).toHaveLength(0);
        expect(history.list()).toHaveLength(0);
      });
    });
  });
});
