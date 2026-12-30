import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scopeOf, scopeParts } from '../../src/auth/index.js';
import { MoveError } from '../../src/files/index.js';
import type { FileMover } from '../../src/files/index.js';
import { OutsideRootError, openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';
import { TrashError } from '../../src/trash/index.js';
import type { Trash } from '../../src/trash/index.js';

const CLAIMS = 'https://filetto.example/claims';
const REST = { via: 'rest' } as const;
const POLICY = {
  version: 'v1',
  scopes: new Map<string, readonly string[]>([
    ['sales', ['営業']],
    ['deep', ['部門/東']],
  ]),
};

async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must fail, but it succeeded');
}

describe('見せる範囲の中だけのフォルダーの操作(scopeParts の mover と trash)', () => {
  let tempRoot: string;
  let source: SourceRoot;
  const moveFolder = vi.fn<FileMover['moveFolder']>();
  const moveFolderToTrash = vi.fn<Trash['moveFolderToTrash']>();
  const restore = vi.fn<Trash['restore']>();
  const list = vi.fn<Trash['list']>();
  const onRefused = vi.fn<() => void>();

  function scoped(name: string): { mover: FileMover; trash: Trash } {
    const scope = scopeOf({ [CLAIMS]: { scope: [name] } }, POLICY);
    const unexpected = (): Promise<never> => Promise.reject(new Error('the operations on files are not expected here'));
    const { mover, trash } = scopeParts({ source, mover: { move: unexpected, moveFolder }, trash: { moveToTrash: unexpected, moveFolderToTrash, list, restore } }, scope, onRefused);
    if (mover === undefined || trash === undefined) throw new Error('the scoped parts must have the mover and the trash');
    return { mover, trash };
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-scope-folder-')));
    const root = path.join(tempRoot, 'source');
    for (const folder of ['営業/子', '営業部/子', '経理/子', '部門/東/子']) fs.mkdirSync(path.join(root, folder), { recursive: true });
    fs.symlinkSync(path.join(root, '経理'), path.join(root, '営業', '近道'), 'junction');
    source = await openSourceRoot(root);
    for (const mock of [moveFolder, moveFolderToTrash, restore, list, onRefused]) mock.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('(F-006 基準 11) 範囲の中なら、元の部品へそのまま渡し、結果を返す', async () => {
    const { mover, trash } = scoped('sales');
    const moved = { kind: 'rename', from: '営業/子', to: '営業/新' } as const;
    const item = { id: 'i', originalPath: '営業/子', deletedAt: '2026-01-02T03:04:05.678Z', size: 1, kind: 'directory' } as const;
    moveFolder.mockResolvedValue(moved);
    moveFolderToTrash.mockResolvedValue(item);

    expect(await mover.moveFolder('営業/子', '営業/新', REST)).toEqual(moved);
    expect(await trash.moveFolderToTrash('営業/子', { via: 'mcp' })).toEqual(item);

    expect(moveFolder.mock.calls).toEqual([['営業/子', '営業/新', REST]]);
    expect(moveFolderToTrash.mock.calls).toEqual([['営業/子', { via: 'mcp' }]]);
    expect(onRefused).not.toHaveBeenCalled();
  });

  it.each([
    ['元だけが外', 'sales', '経理/子', '営業/新'],
    ['先だけが外', 'sales', '営業/子', '経理/新'],
    ['元が、似た名前のフォルダー', 'sales', '営業部', '営業/新'],
    ['先が、似た名前のフォルダーの中', 'sales', '営業/子', '営業部/新'],
    ['元が、見せるフォルダーを中に持つフォルダー', 'deep', '部門', '部門/東/新'],
    ['先が、見せるフォルダーへの途中', 'deep', '部門/東/子', '部門/新'],
    ['元が、範囲の外へ出るリンクの中', 'sales', '営業/近道/子', '営業/新'],
    ['先が、範囲の外へ出るリンクの中', 'sales', '営業/子', '営業/近道/新'],
  ])('(F-006 基準 11) moveFolder の%sなら、MoveError(not-found)を投げて onRefused を呼び、元の部品を呼ばない', async (_label, name, from, to) => {
    const error = await rejection(() => scoped(name).mover.moveFolder(from, to, REST));

    expect(error).toBeInstanceOf(MoveError);
    expect((error as MoveError).code).toBe('not-found');
    expect(onRefused).toHaveBeenCalled();
    expect(moveFolder).not.toHaveBeenCalled();
  });

  it.each([
    ['外', 'sales', '経理/子'],
    ['似た名前のフォルダー', 'sales', '営業部'],
    ['見せるフォルダーを中に持つフォルダー', 'deep', '部門'],
    ['範囲の外へ出るリンクの中', 'sales', '営業/近道/子'],
  ])('(F-006 基準 11) moveFolderToTrash の先が%sなら、TrashError(not-found)を投げて onRefused を呼び、元の部品を呼ばない', async (_label, name, target) => {
    const error = await rejection(() => scoped(name).trash.moveFolderToTrash(target));

    expect(error).toBeInstanceOf(TrashError);
    expect((error as TrashError).code).toBe('not-found');
    expect(onRefused).toHaveBeenCalled();
    expect(moveFolderToTrash).not.toHaveBeenCalled();
  });

  it('(F-006 基準 11) 原本ディレクトリの外を指すパスは、範囲より先に OutsideRootError', async () => {
    const { mover, trash } = scoped('sales');

    for (const call of [() => mover.moveFolder('../x', '経理/x', REST), () => mover.moveFolder('経理/子', '../x', REST), () => trash.moveFolderToTrash('../x')]) {
      expect(await rejection(call)).toBeInstanceOf(OutsideRootError);
    }

    expect(onRefused).not.toHaveBeenCalled();
    expect(moveFolder).not.toHaveBeenCalled();
    expect(moveFolderToTrash).not.toHaveBeenCalled();
  });

  it('(F-006 基準 8・11) フォルダーの項目も、範囲の中だけを一覧に出し(kind を保つ)、範囲の外は復元できない', async () => {
    const itemAt = (id: string, originalPath: string) => ({ id, originalPath, deletedAt: '2026-01-02T03:04:05.678Z', size: 1, kind: 'directory' }) as const;
    list.mockResolvedValue([itemAt('in', '営業/捨'), itemAt('out', '経理/捨'), itemAt('similar', '営業部')]);
    const { trash } = scoped('sales');

    expect(await trash.list()).toEqual([itemAt('in', '営業/捨')]);
    expect(await rejection(() => trash.restore('out'))).toMatchObject({ name: 'TrashError', code: 'not-found' });
    expect(restore).not.toHaveBeenCalled();
  });
});
