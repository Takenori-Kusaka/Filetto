import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contentHashOf, openDerivedStore } from '../../src/derived/index.js';
import type { DerivedStatus, DerivedStore } from '../../src/derived/index.js';
import { openHybridSearch, openTextIndex, toChunks } from '../../src/index/index.js';
import type { HybridSearch, TextIndex } from '../../src/index/index.js';
import { openCatalog, openDocumentSearch } from '../../src/ingest/index.js';
import type { Catalog, DocumentHit, DocumentSearch } from '../../src/ingest/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { openSourceRoot } from '../../src/storage/index.js';

const START = Date.parse('2026-03-01T12:00:00.000Z');
/** Modification time of files that were finished long before the scan */
const OLD = START - 60 * 60 * 1000;
const NO_GLYPHS = { replaced: [], remaining: [] };
const REMAINING_GLYPHS = { replaced: [], remaining: [{ char: '\u{20BB7}', count: 1 }] };

const sha256 = (text: string): string => contentHashOf(Buffer.from(text));

describe('未処理の件数と付記を付けた検索(openDocumentSearch)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledger: Ledger;
  let catalog: Catalog;
  let derived: DerivedStore;
  let textIndex: TextIndex;
  let hybrid: HybridSearch;
  let documents: DocumentSearch;

  function put(relativePath: string, content: string): void {
    const target = path.join(sourceDir, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.utimesSync(target, new Date(OLD), new Date(OLD));
  }

  function remove(relativePath: string): void {
    fs.rmSync(path.join(sourceDir, ...relativePath.split('/')));
  }

  /** Stores and indexes a content, without touching the queue. */
  function index(content: string, record: { status?: DerivedStatus; glyph?: unknown } = {}): void {
    const contentHash = sha256(content);
    const segments = [{ text: content, position: { kind: 'order', index: 1 } }];
    derived.put({ contentHash, status: record.status ?? 'ok', segments, versions: {}, notes: { glyph: record.glyph ?? NO_GLYPHS } });
    textIndex.add(contentHash, toChunks(segments, { characters: 200, overlap: 0 }));
  }

  function process(content: string, record: { status?: DerivedStatus; glyph?: unknown } = {}): void {
    index(content, record);
    catalog.complete(sha256(content));
  }

  const pathsOf = (hits: readonly DocumentHit[]): string[][] => hits.map((hit) => [...hit.paths]);

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-document-search-')));
    sourceDir = path.join(tempRoot, 'source');
    fs.mkdirSync(sourceDir);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });
    catalog = openCatalog({ source: await openSourceRoot(sourceDir), ledger, clock: () => new Date(START) });
    derived = openDerivedStore({ derivedPath: path.join(tempRoot, 'derived') });
    const tokenizer = { tokens: (text: string) => text.split(/\s+/).filter((word) => word !== ''), versions: { tokenizer: 'spaces 1' } };
    textIndex = openTextIndex({ ledger: derived.ledger, tokenizer });
    hybrid = openHybridSearch({ text: textIndex, weights: { text: 3, vector: 7 } });
    documents = openDocumentSearch({ catalog, derived, search: hybrid });
  });

  afterEach(() => {
    derived.close();
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe('[12] 未処理の件数と、候補に入らないもの', () => {
    it('F-002/AC-23 pending は処理待ちのファイルの数で、処理が進むと減る', async () => {
      put('a.txt', '契約 同じ');
      put('b.txt', '契約 同じ');
      put('c.txt', '契約 別');
      await catalog.scan();

      expect((await documents.search('契約')).pending).toBe(3);
      process('契約 同じ');
      expect((await documents.search('契約')).pending).toBe(1);
      process('契約 別');
      expect((await documents.search('契約')).pending).toBe(0);
    });

    it('F-002/AC-24 処理待ちの内容は、索引に在っても候補に入らない', async () => {
      put('done.txt', '契約 済み');
      put('waiting.txt', '契約 待ち');
      await catalog.scan();
      process('契約 済み');
      index('契約 待ち');

      const result = await documents.search('契約');

      expect(result.pending).toBe(1);
      expect(pathsOf(result.hits)).toEqual([['done.txt']]);
    });

    it('F-002/AC-24 原本から消えたファイルの内容は、索引に残っていても候補に入らない', async () => {
      put('kept.txt', '契約 残る');
      put('gone.txt', '契約 消える');
      await catalog.scan();
      process('契約 残る');
      process('契約 消える');
      expect((await documents.search('契約')).hits).toHaveLength(2);

      remove('gone.txt');
      await catalog.scan();
      const result = await documents.search('契約');

      expect(result.pending).toBe(0);
      expect(pathsOf(result.hits)).toEqual([['kept.txt']]);
    });

    it('F-002/AC-24 書き換えられて処理待ちのファイルは、前の内容でも新しい内容でも候補に入らない', async () => {
      put('a.txt', '契約 前の内容');
      await catalog.scan();
      process('契約 前の内容');

      put('a.txt', '契約 書き換えた後の内容');
      await catalog.scan();

      expect(await documents.search('契約')).toEqual({ pending: 1, hits: [] });
    });

    it('F-002/AC-24 書き換えの前の内容をほかのファイルが持っていれば、そのファイルだけが paths に入る', async () => {
      put('a.txt', '契約 同じ');
      put('b.txt', '契約 同じ');
      await catalog.scan();
      process('契約 同じ');

      put('a.txt', '契約 書き換えた後の内容');
      await catalog.scan();
      const result = await documents.search('契約');

      expect(result.pending).toBe(1);
      expect(pathsOf(result.hits)).toEqual([['b.txt']]);
    });
  });

  describe('[13] 件数の上限', () => {
    const EXCLUDED = 60;
    const REMAINING = 25;

    it.each([
      ['既定の 20 件', undefined, 20],
      ['limit の件数', { limit: 3 }, 3],
      ['limit に足りなければ、残りの全部', { limit: 40 }, REMAINING],
    ] as const)('F-002/AC-24 外れるものが上位に在っても、残りの候補で埋まる: %s', async (_label, options, expected) => {
      const excluded = Array.from({ length: EXCLUDED }, (_, i) => `契約 契約 契約 契約 x${i}`);
      const remaining = Array.from({ length: REMAINING }, (_, i) => `契約 予備 予備 予備 r${i}`);
      excluded.forEach((content, i) => put(`excluded-${i}.txt`, content));
      remaining.forEach((content, i) => put(`remaining-${i}.txt`, content));
      await catalog.scan();
      // One half has been removed from the source, the other half still waits.
      excluded.forEach((content, i) => (i % 2 === 0 ? process(content) : index(content)));
      remaining.forEach((content) => process(content));
      excluded.forEach((_content, i) => {
        if (i % 2 === 0) remove(`excluded-${i}.txt`);
      });
      await catalog.scan();
      const excludedHashes = new Set(excluded.map(sha256));
      const top = await hybrid.search('契約', { limit: EXCLUDED });
      expect(top.every((hit) => excludedHashes.has(hit.contentHash))).toBe(true);

      const { pending, hits } = await documents.search('契約', options);

      expect(pending).toBe(EXCLUDED / 2);
      expect(hits).toHaveLength(expected);
      expect(new Set(hits.map((hit: DocumentHit) => hit.contentHash)).size).toBe(expected);
      expect(hits.every((hit: DocumentHit) => remaining.map(sha256).includes(hit.contentHash))).toBe(true);
    });
  });

  describe('[14] 付記', () => {
    it.each([
      ['読み取れなかったもの', 'AC-27', 'unreadable', NO_GLYPHS, ['unreadable']],
      ['日本に無い字が残ったもの', 'AC-17', 'ok', REMAINING_GLYPHS, ['glyph-remaining']],
      ['両方', 'AC-27', 'unreadable', REMAINING_GLYPHS, ['unreadable', 'glyph-remaining']],
      ['どちらでもないもの', 'AC-17', 'ok', NO_GLYPHS, []],
      ['置き換えただけで、残っていないもの', 'AC-17', 'ok', { replaced: [{ from: '资', to: '資', count: 2 }], remaining: [] }, []],
    ] as const)('F-002/AC-27・AC-17 %s(%s)', async (_label, _criterion, status, glyph, notes) => {
      put('a.txt', '契約');
      await catalog.scan();
      process('契約', { status, glyph });

      const { hits } = await documents.search('契約');

      expect(hits.map((hit: DocumentHit) => hit.notes)).toEqual([notes]);
    });
  });

  describe('[15] 候補の形', () => {
    it('F-002/AC-23 同じ内容のファイルが 2 件なら、候補は 1 件で、paths に path の昇順で並ぶ', async () => {
      put('z.txt', '契約 期限');
      put('docs/a.txt', '契約 期限');
      await catalog.scan();
      process('契約 期限');

      const result = await documents.search('契約');

      expect(result).toEqual({
        pending: 0,
        hits: [
          {
            contentHash: sha256('契約 期限'),
            paths: ['docs/a.txt', 'z.txt'],
            ordinal: 0,
            score: expect.any(Number),
            text: '契約 期限',
            positions: [{ kind: 'order', index: 1 }],
            notes: [],
          },
        ],
      });
    });

    it.each([[''], ['  \n']])('F-002/AC-23 空の検索語 %j では hits が空で、pending は返る', async (query) => {
      put('a.txt', '契約 済み');
      put('b.txt', '契約 待ち');
      await catalog.scan();
      process('契約 済み');

      expect(await documents.search(query)).toEqual({ pending: 1, hits: [] });
    });
  });
});
