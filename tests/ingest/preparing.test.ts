import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtractionResult } from '../../src/extract/index.js';
import { startIngestion } from '../../src/ingest/index.js';
import type { Ingestion, IngestionParts } from '../../src/ingest/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import type { SourceRoot } from '../../src/storage/index.js';

/** Upper limit of every wait. Reached only when the test fails */
const WAIT = { timeout: 5_000, interval: 5 };

interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

describe('最初の走査が済んだか(preparing)', () => {
  let root: string;
  let source: SourceRoot;
  let ingestions: Ingestion[];
  let gates: Gate[];
  /** The scheduled scans. They run only when the test calls them */
  let scans: (() => void)[];
  /** How many times the folder of the originals was read */
  let reads: number;
  /** Runs before the folder of the originals is read. A rejection makes the scan fail */
  let beforeRead: () => Promise<void>;
  /** The documents given to the extractor */
  let extracting: string[];
  let beforeExtract: () => Promise<void>;

  const heldGate = (): Gate => {
    const made = gate();
    gates.push(made);
    return made;
  };

  const parts: IngestionParts = {
    openExtractor: () => ({
      versions: { extractor: 'fake 1' },
      extract: async ({ name, content }): Promise<ExtractionResult> => {
        if (!name.endsWith('.png')) {
          extracting.push(name);
          await beforeExtract();
        }
        return { status: 'ok', segments: [{ text: Buffer.from(content).toString('latin1').slice(0, 100), position: null }], usedOcr: false, durationMs: 1 };
      },
      close: async () => undefined,
    }),
    ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
    openTokenizer: async () => ({ versions: { tokenizer: 'words 1' }, tokens: (text) => text.split(/\s+/).filter((word) => word !== '') }),
  };

  async function launch(overrides: IngestionParts = {}): Promise<Ingestion> {
    const ingestion = await startIngestion({
      source,
      derivedPath: path.join(root, 'derived'),
      modelPath: path.join(root, 'models'),
      extract: { concurrency: 1, timeoutMs: 60_000 },
      chunk: { characters: 400, overlap: 100 },
      weights: { text: 3, vector: 7 },
      scanIntervalMs: 60_000,
      log: () => undefined,
      timers: { setTimeout: (fn) => scans.push(fn), clearTimeout: () => undefined },
      parts: { ...parts, ...overrides },
    });
    ingestions.push(ingestion);
    return ingestion;
  }

  /** Runs the scheduled scan. Does not wait for its end */
  async function startNextScan(): Promise<void> {
    const scan = await vi.waitFor(() => {
      const scheduled = scans.shift();
      if (scheduled === undefined) throw new Error('no scan is scheduled');
      return scheduled;
    }, WAIT);
    scan();
  }

  const untilReads = (count: number): Promise<void> => vi.waitFor(() => expect(reads).toBe(count), WAIT);
  const untilPrepared = (ingestion: Ingestion): Promise<void> => vi.waitFor(() => expect(ingestion.preparing()).toBe(false), WAIT);

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-preparing-')));
    const directory = path.join(root, 'source');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'a.txt'), 'apple');
    fs.utimesSync(path.join(directory, 'a.txt'), new Date(0), new Date(0));
    const real = await openSourceRoot(directory);
    source = {
      ...real,
      list: async (target) => {
        reads += 1;
        await beforeRead();
        return await real.list(target);
      },
    };
    ingestions = [];
    gates = [];
    scans = [];
    reads = 0;
    extracting = [];
    beforeRead = async () => undefined;
    beforeExtract = async () => undefined;
  });

  afterEach(async () => {
    for (const { open } of gates) open();
    for (const ingestion of ingestions) await ingestion.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('DF-001 最初の走査が終わるまでは true。終わると、処理待ちが残っていても、次の走査の間も false', async () => {
    const reading = heldGate();
    const extraction = heldGate();
    beforeRead = () => reading.opened;
    beforeExtract = () => extraction.opened;

    const ingestion = await launch();
    expect(ingestion.preparing()).toBe(true);
    await untilReads(1);
    expect(ingestion.preparing()).toBe(true);

    reading.open();
    await vi.waitFor(() => expect(extracting).toEqual(['a.txt']), WAIT);
    expect(ingestion.preparing()).toBe(false);
    expect(ingestion.status().pending).toBe(1);

    const second = heldGate();
    beforeRead = () => second.opened;
    await startNextScan();
    await untilReads(2);
    expect(ingestion.preparing()).toBe(false);
  });

  it('DF-001 最初の走査が失敗したら true のままで、次に成功した走査で false になる。その後の失敗では true へ戻らない', async () => {
    const fail = (): Promise<void> => Promise.reject(new Error('the folder cannot be read'));
    beforeRead = fail;
    const ingestion = await launch();
    // The end of a failed scan also settles
    await ingestion.settled();
    expect(reads).toBe(1);
    expect(ingestion.preparing()).toBe(true);

    beforeRead = async () => undefined;
    await startNextScan();
    await untilPrepared(ingestion);

    beforeRead = fail;
    await startNextScan();
    // The following scan is scheduled when the failed one has ended
    await vi.waitFor(() => expect(scans).toHaveLength(1), WAIT);
    expect(reads).toBe(3);
    expect(ingestion.preparing()).toBe(false);
  });

  it('DF-001 取り込みを始められなければ true のまま', async () => {
    const ingestion = await launch({
      openExtractor: () => {
        throw new Error('the extractor cannot start');
      },
    });
    await ingestion.settled();

    expect(reads).toBe(0);
    expect(ingestion.preparing()).toBe(true);
  });

  it('DF-001 ほかのプロセスが取り込んでいるとき(follower)は、準備が済めば、自分では走査しなくても false', async () => {
    const leader = await launch();
    await leader.settled();
    expect(reads).toBe(1);

    const follower = await launch();
    await follower.settled();

    expect([leader.role(), follower.role()]).toEqual(['leader', 'follower']);
    expect(follower.preparing()).toBe(false);
    expect(reads).toBe(1);
  });
});
