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
const OLD = START - 60_000;

/** GET /api/files assigns an identifier to each file it lists. Here `fileKeys.assign` stands for it. */
describe('走査より先に一覧が識別子を割り当てたときの、Filetto の外での移動(openCatalog)', () => {
  let root: string;
  let ledger: Ledger;
  let fileKeys: FileKeys;
  let catalog: Catalog;
  let now: number;
  let keyOfA: string;
  let keyOfB: string;

  const at = (name: string): string => path.join(root, 'source', name);
  const write = (name: string, content: string, modifiedMs = OLD): void => {
    fs.writeFileSync(at(name), content);
    fs.utimesSync(at(name), new Date(modifiedMs), new Date(modifiedMs));
  };

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-listed-')));
    fs.mkdirSync(path.join(root, 'source', 'docs'), { recursive: true });
    ledger = openLedger({ path: path.join(root, 'test.db') });
    fileKeys = openFileKeys(ledger);
    now = START;
    catalog = openCatalog({ source: await openSourceRoot(path.join(root, 'source')), ledger, fileKeys, clock: () => new Date(now) });
    write('a.txt', 'alpha');
    write('b.txt', 'beta');
    await catalog.scan();
    keyOfA = fileKeys.assign('a.txt');
    keyOfB = fileKeys.assign('b.txt');
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('(F-006 基準 14) 走査は、前のパスの識別子を新しいパスへ継がせ、一覧が割り当てた識別子はどのパスも指さなくなる', async () => {
    fs.renameSync(at('a.txt'), at('docs/a2.txt'));
    fs.renameSync(at('b.txt'), at('b2.txt'));
    const listed = [fileKeys.assign('docs/a2.txt'), fileKeys.assign('b2.txt')];

    const report = await catalog.scan();

    expect([...report.moved].sort((x, y) => (x.from < y.from ? -1 : 1))).toEqual([
      { from: 'a.txt', to: 'docs/a2.txt' },
      { from: 'b.txt', to: 'b2.txt' },
    ]);
    // The next list and the next scan give the same identifiers
    for (let round = 0; round < 2; round += 1) {
      expect([fileKeys.assign('docs/a2.txt'), fileKeys.assign('b2.txt')]).toEqual([keyOfA, keyOfB]);
      expect([keyOfA, keyOfB].map((key) => fileKeys.pathOf(key))).toEqual(['docs/a2.txt', 'b2.txt']);
      expect(['a.txt', 'b.txt'].map((name) => fileKeys.find(name))).toEqual([undefined, undefined]);
      expect(listed.map((key) => fileKeys.pathOf(key))).toEqual([undefined, undefined]);
      await catalog.scan();
    }
  });

  it('(F-006 基準 14) 移動先が次の走査へ回っても、その次の走査で、前のパスの識別子を継がせる', async () => {
    fs.rmSync(at('a.txt'));
    write('a2.txt', 'alpha', START);
    const listed = fileKeys.assign('a2.txt');
    expect((await catalog.scan()).deferred).toEqual(['a2.txt']);
    expect(fileKeys.assign('a2.txt')).toBe(listed);

    now = START + 60_000;
    expect((await catalog.scan()).moved).toEqual([{ from: 'a.txt', to: 'a2.txt' }]);

    expect(fileKeys.find('a2.txt')).toBe(keyOfA);
    expect(fileKeys.find('a.txt')).toBeUndefined();
    expect(fileKeys.pathOf(listed)).toBeUndefined();
  });

  it.each<[string, () => string[]]>([
    [
      '内容が違う',
      () => {
        fs.rmSync(at('a.txt'));
        write('new.txt', 'gamma');
        return ['new.txt'];
      },
    ],
    [
      '元のファイルが残っている(コピー)',
      () => {
        write('new.txt', 'alpha');
        return ['new.txt'];
      },
    ],
    [
      '同じ内容の先が 2 つ在る',
      () => {
        fs.rmSync(at('a.txt'));
        write('new.txt', 'alpha');
        write('new2.txt', 'alpha');
        return ['new.txt', 'new2.txt'];
      },
    ],
  ])('(F-006 基準 14) 移動とみなさないときは、一覧が割り当てた識別子が、走査の後もそのまま残る: %s', async (_label, change) => {
    const names = change();
    const listed = names.map((name) => fileKeys.assign(name));

    expect((await catalog.scan()).moved).toEqual([]);

    expect(names.map((name) => fileKeys.find(name))).toEqual(listed);
    expect(listed).not.toContain(keyOfA);
  });

  it('(F-006 基準 14) Filetto の中での移動で、もう新しいパスに在る識別子は、走査の後も変わらない', async () => {
    fs.renameSync(at('a.txt'), at('a2.txt'));
    fileKeys.release('a.txt');
    fileKeys.bind('a2.txt', keyOfA);
    expect(fileKeys.assign('a2.txt')).toBe(keyOfA);

    expect((await catalog.scan()).moved).toEqual([{ from: 'a.txt', to: 'a2.txt' }]);

    expect(fileKeys.find('a2.txt')).toBe(keyOfA);
  });
});
