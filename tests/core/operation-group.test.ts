import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFilettoClient } from '../../packages/core/src/index.js';
import type { FileOperations, FileOperationsState, FilettoClientOptions } from '../../packages/core/src/index.js';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

type FetchLike = NonNullable<FilettoClientOptions['fetch']>;

interface Fake {
  readonly operations: FileOperations;
  /** One request in one line: method, path, and what it points at */
  readonly calls: string[];
}

const SERVER_TIMEOUT_MS = 60_000;

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Operations on a server where the requests with the given numbers (from 0) fail, and the others succeed */
function fakeOperations(...failing: readonly number[]): Fake {
  const calls: string[] = [];
  const fetch = async (input: string, init?: { method?: string; body?: unknown }): Promise<Response> => {
    const url = new URL(input);
    const sent = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, string>) : {};
    const target = url.searchParams.get('path') ?? sent['path'] ?? (sent['from'] === undefined ? '' : `${sent['from']} > ${sent['to']}`);
    const route = `${init?.method ?? 'GET'} ${url.pathname}`;
    const index = calls.length;
    calls.push(`${route} ${target}`.trim());
    if (failing.includes(index)) return json(409, { error: { code: 'conflict', message: '' } });
    if (route.startsWith('DELETE ')) return json(200, { id: `id-${target}`, originalPath: target, deletedAt: '2026-01-02T03:04:05.678Z', size: 1 });
    if (route.endsWith('/restore')) return json(200, { id: 'restored', originalPath: '', deletedAt: '2026-01-02T03:04:05.678Z', size: 1 });
    if (route === 'POST /api/files/content') return json(201, { path: target, size: 1, sha256: '0'.repeat(64) });
    if (route === 'POST /api/folders') return json(201, { path: target });
    return json(200, { kind: 'file', from: sent['from'], to: sent['to'] });
  };
  return { operations: createFilettoClient({ baseUrl: 'http://localhost:8787', fetch: fetch as FetchLike }).createFileOperations(), calls };
}

const remove = (operations: FileOperations, ...paths: readonly string[]): Promise<void> => operations.remove(paths.map((target) => ({ path: target, kind: 'file' as const })));
const copy = (operations: FileOperations, ...items: ReadonlyArray<readonly [string, string]>): Promise<void> => operations.copy(items.map(([from, to]) => ({ from, to })));
const move = (operations: FileOperations, from: string, to: string): Promise<void> => operations.move([{ from, to, kind: 'file' }]);

const restored = (target: string): string => `POST /api/trash/${encodeURIComponent(`id-${target}`)}/restore`;

describe('ファイルの操作のまとめ(operations.group)', () => {
  describe('まとめた取り消し', () => {
    it('F-007/AC-16 remove → copy をまとめると、undo 1 回で、置いたものをゴミ箱へ入れてから、元のものを復元する', async () => {
      const { operations, calls } = fakeOperations();

      await operations.group(async () => {
        await remove(operations, 'b.txt');
        await copy(operations, ['a.txt', 'b.txt']);
      });
      expect(calls).toEqual(['DELETE /api/files b.txt', 'POST /api/files/copy a.txt > b.txt']);
      expect(operations.getState().undoable).toEqual({ kind: 'copy', count: 2 });
      await operations.undo();

      expect(calls.slice(2)).toEqual(['DELETE /api/files b.txt', restored('b.txt')]);
      const state = operations.getState();
      expect(state).toMatchObject({ kind: 'undo', running: false, undoable: null });
      await operations.undo();
      expect(operations.getState()).toBe(state);
      expect(calls).toHaveLength(4);
    });

    it('F-007/AC-16 3 つの操作の全部の項目を、行った逆の順に取り消す。count は成功した項目の合計', async () => {
      const { operations, calls } = fakeOperations();

      await operations.group(async () => {
        await remove(operations, '1', '2');
        await move(operations, '3', '1');
        await operations.upload([{ path: '2', content: new Blob(['x']) }, { path: '4', content: new Blob(['y']) }]);
      });
      expect(operations.getState().undoable).toEqual({ kind: 'upload', count: 5 });
      const sent = calls.length;
      await operations.undo();

      expect(calls.slice(sent)).toEqual(['DELETE /api/files 4', 'DELETE /api/files 2', 'POST /api/files/move 1 > 3', restored('2'), restored('1')]);
      expect(operations.getState().undoable).toBeNull();
    });

    it('F-007/AC-16 失敗した項目は数えず、取り消さない。kind は最後に成功した項目の在った操作の種類', async () => {
      // The copy of the second item and the whole move fail
      const { operations, calls } = fakeOperations(2, 3);

      await operations.group(async () => {
        await remove(operations, 'x');
        await copy(operations, ['a', 'x'], ['b', 'y']);
        await move(operations, 'c', 'z');
      });
      expect(operations.getState()).toMatchObject({ kind: 'move', undoable: { kind: 'copy', count: 2 } });
      await operations.undo();

      expect(calls.slice(4)).toEqual(['DELETE /api/files x', restored('x')]);
    });

    it('F-007/AC-16 取り消しの一部が失敗したら、失敗した項目だけが undoable に残り、もう一度の undo でやり直す', async () => {
      // Requests 3 to 5 are the undo; the first and the last of them fail
      const { operations, calls } = fakeOperations(3, 5);
      await operations.group(async () => {
        await remove(operations, '1', '2');
        await copy(operations, ['a', '1']);
      });

      await operations.undo();
      expect(calls.slice(3)).toEqual(['DELETE /api/files 1', restored('2'), restored('1')]);
      expect(operations.getState()).toMatchObject({ kind: 'undo', running: false, undoable: { kind: 'copy', count: 2 } });

      await operations.undo();
      expect(calls.slice(6)).toEqual(['DELETE /api/files 1', restored('1')]);
      expect(operations.getState().undoable).toBeNull();
    });
  });

  describe('まとめの境', () => {
    it('F-007/AC-16 まとめの前の操作までは、さかのぼって取り消さない', async () => {
      const { operations, calls } = fakeOperations();
      await move(operations, 'before', 'after');
      await operations.group(async () => {
        await remove(operations, 'x');
        await copy(operations, ['a', 'x']);
      });

      await operations.undo();
      await operations.undo();

      expect(calls.slice(3)).toEqual(['DELETE /api/files x', restored('x')]);
    });

    it('F-007/AC-16 まとめの後の操作は、いままでどおり 1 回ずつ取り消す', async () => {
      const { operations, calls } = fakeOperations();
      await operations.group(() => remove(operations, 'x'));
      await operations.createFolder('one');
      await operations.createFolder('two');
      expect(operations.getState().undoable).toEqual({ kind: 'create-folder', count: 1 });

      await operations.undo();
      await operations.undo();

      expect(calls.slice(3)).toEqual(['DELETE /api/folders two']);
    });

    it('F-007/AC-16 続けて 2 回まとめたら、取り消せるのは後のまとめだけ', async () => {
      const { operations, calls } = fakeOperations();
      await operations.group(() => remove(operations, 'first'));
      await operations.group(() => remove(operations, 'second'));
      expect(operations.getState().undoable).toEqual({ kind: 'remove', count: 1 });

      await operations.undo();
      await operations.undo();

      expect(calls.slice(2)).toEqual([restored('second')]);
    });

    it('F-007/AC-16 1 つも成功しなければ、まとめの前の undoable を保ち、それを取り消せる', async () => {
      const { operations, calls } = fakeOperations(1, 2);
      await move(operations, 'before', 'after');
      await operations.group(async () => {
        await remove(operations, 'x');
        await copy(operations, ['a', 'x']);
      });
      expect(operations.getState()).toMatchObject({ kind: 'copy', undoable: { kind: 'move', count: 1 } });

      await operations.undo();

      expect(calls.slice(3)).toEqual(['POST /api/files/move after > before']);
      expect(operations.getState().undoable).toBeNull();
    });

    it('F-007/AC-16 操作の無いまとめは、要求を送らず、状態の参照も変えない', async () => {
      const { operations, calls } = fakeOperations();
      await remove(operations, 'x');
      const state = operations.getState();

      await expect(operations.group(() => Promise.resolve('nothing'))).resolves.toBe('nothing');

      expect(operations.getState()).toBe(state);
      expect(calls).toHaveLength(1);
    });
  });

  describe('work の戻り値と例外', () => {
    it('F-007/AC-16 work の戻り値を、そのまま返す', async () => {
      const { operations } = fakeOperations();
      const value = { made: 1 };

      const result: { made: number } = await operations.group(async () => {
        await remove(operations, 'x');
        return value;
      });

      expect(result).toBe(value);
    });

    it('F-007/AC-16 work が投げたら、そこまでの成功をまとめ、同じものを投げ直す。その後の操作は、まとめに入らない', async () => {
      const { operations, calls } = fakeOperations();
      const thrown = new Error('stopped');

      await expect(
        operations.group(async () => {
          await remove(operations, 'x');
          await copy(operations, ['a', 'x']);
          throw thrown;
        }),
      ).rejects.toBe(thrown);
      expect(operations.getState()).toMatchObject({ running: false, undoable: { kind: 'copy', count: 2 } });
      await operations.undo();
      expect(calls.slice(2)).toEqual(['DELETE /api/files x', restored('x')]);

      await operations.createFolder('one');
      await operations.createFolder('two');
      expect(operations.getState().undoable).toEqual({ kind: 'create-folder', count: 1 });
    });

    it('F-007/AC-16 1 つも成功しないまま work が投げたら、まとめの前の undoable を保って投げ直す', async () => {
      const { operations } = fakeOperations();
      await remove(operations, 'x');

      await expect(operations.group(() => Promise.reject('not an error'))).rejects.toBe('not an error');

      expect(operations.getState().undoable).toEqual({ kind: 'remove', count: 1 });
    });
  });

  describe('まとめの中', () => {
    it('F-007/AC-16 操作ごとの kind・running・items は、まとめないときと同じ順に変わる', async () => {
      const steps = async (operations: FileOperations): Promise<void> => {
        await remove(operations, 'x', 'y');
        await copy(operations, ['a', 'x'], ['b', 'y']);
      };
      const record = async (run: (operations: FileOperations) => Promise<void>): Promise<string[]> => {
        // The second copy fails
        const { operations } = fakeOperations(3);
        const seen: string[] = [];
        operations.subscribe(({ kind, running, items }: FileOperationsState) => {
          const one = JSON.stringify({ kind, running, items });
          // How often the listeners are called without such a change is not promised
          if (one !== seen.at(-1)) seen.push(one);
        });
        await run(operations);
        return seen;
      };

      const grouped = await record((operations) => operations.group(() => steps(operations)));

      expect(grouped.length).toBeGreaterThan(0);
      expect(grouped).toEqual(await record(steps));
    });

    it('F-007/AC-16 まとめの中の undo は何もせず、まとめの前の操作も、まとめの中の操作も取り消さない', async () => {
      const { operations, calls } = fakeOperations();
      await move(operations, 'before', 'after');

      await operations.group(async () => {
        const first = operations.getState();
        await operations.undo();
        expect(operations.getState()).toBe(first);
        await remove(operations, 'x');
        const second = operations.getState();
        await operations.undo();
        expect(operations.getState()).toBe(second);
        await copy(operations, ['a', 'x']);
      });

      expect(calls).toEqual(['POST /api/files/move before > after', 'DELETE /api/files x', 'POST /api/files/copy a > x']);
      expect(operations.getState().undoable).toEqual({ kind: 'copy', count: 2 });
      await operations.undo();
      expect(calls.slice(3)).toEqual(['DELETE /api/files x', restored('x')]);
    });

    it('F-007/AC-16 まとめの中の group は、外側のまとめに入る', async () => {
      const { operations, calls } = fakeOperations();

      await operations.group(async () => {
        await remove(operations, '1');
        const inner = await operations.group(async () => {
          await remove(operations, '2');
          await copy(operations, ['a', '2']);
          return 'inner';
        });
        expect(inner).toBe('inner');
        // Still inside the outer group after the inner one has ended
        await operations.undo();
        await copy(operations, ['b', '1']);
      });
      expect(calls).toHaveLength(4);
      expect(operations.getState().undoable).toEqual({ kind: 'copy', count: 4 });
      await operations.undo();

      expect(calls.slice(4)).toEqual(['DELETE /api/files 1', 'DELETE /api/files 2', restored('2'), restored('1')]);
    });

    it('F-007/AC-16 中の group が投げても、外側で受ければ、その成功は外側のまとめに入る', async () => {
      const { operations, calls } = fakeOperations();

      await operations.group(async () => {
        await expect(
          operations.group(async () => {
            await remove(operations, '1');
            throw new Error('inner');
          }),
        ).rejects.toThrow('inner');
        await remove(operations, '2');
      });
      expect(operations.getState().undoable).toEqual({ kind: 'remove', count: 2 });
      await operations.undo();

      expect(calls.slice(2)).toEqual([restored('2'), restored('1')]);
    });
  });

  describe('実物のサーバーへつなぐ', () => {
    let tempRoot: string;
    let sourceDir: string;
    let running: Running | undefined;
    let operations: FileOperations;

    function disk(): string[] {
      return fs
        .readdirSync(sourceDir, { recursive: true, withFileTypes: true })
        .map((dirent) => {
          const absolute = path.join(dirent.parentPath, dirent.name);
          const relative = path.relative(sourceDir, absolute).split(path.sep).join('/');
          return dirent.isFile() ? `${relative}: ${fs.readFileSync(absolute, 'utf8')}` : `${relative}/`;
        })
        .sort();
    }

    beforeEach(async () => {
      running = undefined;
      tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-core-group-')));
      sourceDir = path.join(tempRoot, 'source');
      fs.mkdirSync(path.join(sourceDir, 'docs'), { recursive: true });
      for (const file of ['a &.txt', '二.txt', 'docs/a &.txt', 'docs/二.txt']) fs.writeFileSync(path.join(sourceDir, file), `content of ${file}`);
      const result = await start({
        env: {
          FILETTO_SOURCE_PATH: sourceDir,
          FILETTO_LORE_PATH: path.join(tempRoot, 'lore'),
          FILETTO_TRASH_PATH: path.join(tempRoot, 'trash'),
          FILETTO_DERIVED_PATH: path.join(tempRoot, 'derived'),
        },
        stderr: { write: () => true },
        listen: false,
        ingestion: false,
      });
      if (!result.ok) throw new Error(`the server must start, but the exit code was ${result.exitCode}`);
      const server = result.running;
      running = server;
      const fetch = (async (input: string, init?: RequestInit) => await server.handle(new Request(input, init))) as FetchLike;
      operations = createFilettoClient({ baseUrl: 'http://localhost', fetch }).createFileOperations();
    }, SERVER_TIMEOUT_MS);

    afterEach(async () => {
      try {
        await running?.close();
      } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }, SERVER_TIMEOUT_MS);

    const PAIRS = ['a &.txt', '二.txt'].map((name) => ({ from: name, to: `docs/${name}` }));

    it.each<[string, () => Promise<void>, (name: string) => string, boolean]>([
      ['copy', () => operations.copy(PAIRS), (name) => `content of ${name}`, true],
      ['move', () => operations.move(PAIRS.map((pair) => ({ ...pair, kind: 'file' as const }))), (name) => `content of ${name}`, false],
      ['upload', () => operations.upload(PAIRS.map(({ from, to }) => ({ path: to, content: new Blob([`uploaded ${from}`]) }))), (name) => `uploaded ${name}`, true],
    ])(
      'F-007/AC-16 置き換える %s の後に undo を 1 回呼ぶと、置いた項目が消え、元の中身が元のパスへ戻る',
      async (kind, place, content, sourceStays) => {
        const before = disk();

        await operations.group(async () => {
          await operations.remove(PAIRS.map(({ to }) => ({ path: to, kind: 'file' as const })));
          await place();
        });
        expect(operations.getState()).toMatchObject({ kind, running: false, undoable: { kind, count: 4 } });
        const replaced = PAIRS.map(({ from, to }) => `${to}: ${content(from)}`);
        const sources = sourceStays ? PAIRS.map(({ from }) => `${from}: content of ${from}`) : [];
        expect(disk()).toEqual(['docs/', ...replaced, ...sources].sort());

        await operations.undo();

        expect(operations.getState().items.map(({ error }) => error)).toEqual([null, null, null, null]);
        expect(operations.getState().undoable).toBeNull();
        expect(disk()).toEqual(before);
      },
      SERVER_TIMEOUT_MS,
    );
  });
});
