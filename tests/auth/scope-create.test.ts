import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scopeOf, scopeParts } from '../../src/auth/index.js';
import { CreateError } from '../../src/files/index.js';
import type { FileCreator } from '../../src/files/index.js';
import { OutsideRootError, openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

const CLAIMS = 'https://filetto.example/claims';
const REST = { via: 'rest' } as const;
const POLICY = {
  version: 'v1',
  scopes: new Map<string, readonly string[]>([
    ['sales', ['営業']],
    ['deep', ['部門/東']],
  ]),
};

async function* noContent(): AsyncGenerator<Uint8Array> {
  // empty
}

async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  throw new Error('the call must fail, but it succeeded');
}

describe('見せる範囲の中だけの作成・アップロード・コピー(scopeParts の creator)', () => {
  let tempRoot: string;
  let source: SourceRoot;
  const createFolder = vi.fn<FileCreator['createFolder']>();
  const upload = vi.fn<FileCreator['upload']>();
  const copy = vi.fn<FileCreator['copy']>();
  const onRefused = vi.fn<() => void>();

  function scoped(...names: string[]): FileCreator {
    const scope = scopeOf({ [CLAIMS]: { scope: names } }, POLICY);
    const { creator } = scopeParts({ source, creator: { createFolder, upload, copy } }, scope, onRefused);
    if (creator === undefined) throw new Error('the scoped parts must have the creator');
    return creator;
  }

  function expectNoCall(): void {
    for (const operation of [createFolder, upload, copy]) expect(operation).not.toHaveBeenCalled();
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-scope-create-')));
    const root = path.join(tempRoot, 'source');
    for (const folder of ['営業', '営業部', '経理', '部門/東']) fs.mkdirSync(path.join(root, folder), { recursive: true });
    fs.writeFileSync(path.join(root, '営業', 'a.txt'), 'a\n');
    fs.writeFileSync(path.join(root, '経理', 'b.txt'), 'b\n');
    fs.symlinkSync(path.join(root, '経理'), path.join(root, '営業', '近道'), 'junction');
    source = await openSourceRoot(root);
    for (const mock of [createFolder, upload, copy, onRefused]) mock.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('(F-006 基準 11) 範囲の中なら、元の部品へそのまま渡し、結果を返す', async () => {
    const creator = scoped('sales');
    const content = noContent();
    const uploadOptions = { via: 'rest', expectedSize: 0 } as const;
    const results = [{ path: '営業/new' }, { path: '営業/x', size: 0, sha256: 'hash' }, { kind: 'file', from: '営業/a.txt', to: '営業/b.txt' }] as const;
    createFolder.mockResolvedValue(results[0]);
    upload.mockResolvedValue(results[1]);
    copy.mockResolvedValue(results[2]);

    expect(await creator.createFolder('営業/new', REST)).toEqual(results[0]);
    expect(await creator.upload('営業/x', content, uploadOptions)).toEqual(results[1]);
    expect(await creator.copy('営業/a.txt', '営業/b.txt', REST)).toEqual(results[2]);

    expect(createFolder.mock.calls).toEqual([['営業/new', REST]]);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0]?.[0]).toBe('営業/x');
    expect(upload.mock.calls[0]?.[1]).toBe(content);
    expect(upload.mock.calls[0]?.[2]).toEqual(uploadOptions);
    expect(copy.mock.calls).toEqual([['営業/a.txt', '営業/b.txt', REST]]);
    expect(onRefused).not.toHaveBeenCalled();
  });

  it.each<[string, string, (creator: FileCreator) => Promise<unknown>]>([
    ['createFolder の先が外', 'sales', (creator) => creator.createFolder('経理/new', REST)],
    ['createFolder の先が、似た名前のフォルダーの中', 'sales', (creator) => creator.createFolder('営業部/new', REST)],
    ['createFolder の先が、見せるフォルダーへの途中', 'deep', (creator) => creator.createFolder('部門/new', REST)],
    ['createFolder の先が、範囲の外へ出るリンクの中', 'sales', (creator) => creator.createFolder('営業/近道/new', REST)],
    ['upload の先が外', 'sales', (creator) => creator.upload('経理/x', noContent(), REST)],
    ['upload の先が、範囲の外へ出るリンクの中', 'sales', (creator) => creator.upload('営業/近道/x', noContent(), REST)],
    ['copy の元だけが外', 'sales', (creator) => creator.copy('経理/b.txt', '営業/b.txt', REST)],
    ['copy の元が、範囲の外へ出るリンクの中', 'sales', (creator) => creator.copy('営業/近道/b.txt', '営業/b.txt', REST)],
    ['copy の先だけが外', 'sales', (creator) => creator.copy('営業/a.txt', '経理/a.txt', REST)],
  ])('(F-006 基準 11) %sなら、not-found を投げて onRefused を呼び、元の部品を呼ばない', async (_label, name, call) => {
    const error = await rejection(() => call(scoped(name)));

    expect(error).toBeInstanceOf(CreateError);
    expect((error as CreateError).code).toBe('not-found');
    expect(onRefused).toHaveBeenCalled();
    expectNoCall();
  });

  it.each<[string, (creator: FileCreator) => Promise<unknown>]>([
    ['createFolder', (creator) => creator.createFolder('../x', REST)],
    ['upload', (creator) => creator.upload('../x', noContent(), REST)],
    ['copy の元', (creator) => creator.copy('../x', '経理/x', REST)],
    ['copy の先(元は範囲の外)', (creator) => creator.copy('経理/b.txt', '../x', REST)],
  ])('(F-006 基準 11) 原本ディレクトリの外を指すパスは、範囲より先に OutsideRootError: %s', async (_label, call) => {
    expect(await rejection(() => call(scoped('sales')))).toBeInstanceOf(OutsideRootError);

    expect(onRefused).not.toHaveBeenCalled();
    expectNoCall();
  });

  it('creator を渡さなければ、絞った部品にも無い', () => {
    const scope = scopeOf({ [CLAIMS]: { scope: ['sales'] } }, POLICY);

    expect(scopeParts({ source }, scope, onRefused).creator).toBeUndefined();
  });
});
