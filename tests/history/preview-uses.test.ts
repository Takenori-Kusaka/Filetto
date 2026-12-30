// プレビューと縮小表示のための読み出しを、取得の記録(document_uses)に数えないこと(F-006 基準 19・22、F-003 基準 58)。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

// Every start opens the Lore storage.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const OLD = new Date('2026-01-02T03:04:05.000Z');
const SMALL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAUSURBVAiZY2RgYPjPwMDAwMQABQAOKAEDtjjK0wAAAABJRU5ErkJggg==', 'base64');

describe('プレビューと縮小表示の、取得の記録', () => {
  let root: string;
  let running: Running | undefined;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-f006-uses-')));
    fs.mkdirSync(path.join(root, 'source'));
  });
  afterEach(async () => {
    await running?.close();
    running = undefined;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** Starts, and waits until the files that are present have been processed. The text of every file is its name */
  async function run(): Promise<Running> {
    const stderr: string[] = [];
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: path.join(root, 'source'),
        FILETTO_LORE_PATH: path.join(root, 'lore'),
        FILETTO_TRASH_PATH: path.join(root, 'trash'),
        FILETTO_DERIVED_PATH: path.join(root, 'derived'),
        // LibreOffice の引数を受けると、すぐに誤りで終わるコマンド。原本を読んだ後に、変換が失敗する。
        FILETTO_SOFFICE_PATH: process.execPath,
      },
      stderr: { write: (text: string) => stderr.push(text) },
      listen: false,
      ingestion: {
        scanIntervalMs: 3_600_000,
        parts: {
          openExtractor: () => ({
            versions: { extractor: 'fake 1' },
            extract: async ({ name }) => ({ status: 'ok', segments: [{ text: name, position: null }], usedOcr: false, durationMs: 1 }),
            close: async () => undefined,
          }),
          ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
          openTokenizer: async () => ({ versions: { tokenizer: 'words 1' }, tokens: (text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '') }),
        },
      },
    });
    if (!result.ok) throw new Error(`start must succeed, but it returned exitCode ${result.exitCode}: ${stderr.join('')}`);
    running = result.running;
    await running.ingestion?.settled();
    return running;
  }

  it('(F-006 基準 19・22) 縮小表示(成功)もプレビュー(変換の失敗)も記録せず、その後の原本の取得だけを記録する', async () => {
    for (const [name, content] of [['pictureword.png', SMALL_PNG], ['officeword.docx', 'not a real document']] as const) {
      const target = path.join(root, 'source', name);
      fs.writeFileSync(target, content);
      fs.utimesSync(target, OLD, OLD);
    }
    const server = await run();
    const get = async (target: string): Promise<Response> => await server.handle(new Request(`http://localhost${target}`));
    const idOf = async (word: string): Promise<string> => {
      const { hits } = (await (await get(`/api/search?q=${word}`)).json()) as { hits: { files: { id: string }[] }[] };
      return hits[0]?.files[0]?.id ?? '';
    };
    const uses = (): unknown[] => {
      const db = new DatabaseSync(path.join(root, 'lore', 'filetto.db'), { timeout: 5000 });
      try {
        return db.prepare('SELECT kind, file_key FROM document_uses ORDER BY seq').all().map((row) => [row['kind'], row['file_key']]);
      } finally {
        db.close();
      }
    };
    const [picture, office] = [await idOf('pictureword'), await idOf('officeword')];
    const before = uses();
    expect(before).toEqual([['search', picture], ['search', office]]);

    const thumbnail = await get(`/api/documents/${picture}/thumbnail`);
    expect(thumbnail.status, await thumbnail.text()).toBe(200);
    const preview = await get(`/api/documents/${office}/preview`);
    expect(preview.status).toBe(409);
    expect(await preview.json()).toMatchObject({ error: { code: 'no-preview', reason: 'failed' } });

    // 次の取得の記録だけが増える
    await (await get(`/api/documents/${picture}/content`)).arrayBuffer();
    await vi.waitFor(() => expect(uses()).toEqual([...before, ['content', picture]]), { timeout: 8000, interval: 10 });
  });
});
