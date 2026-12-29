// ネットワークを切った状態で、本物のモデルを使って取り込みと検索を通す(F-002 基準 11・12)。
// scripts/offline/run.mjs が、モデルを取得した後に、ネットワークの無い名前空間の中でこのテストを流す。
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DocumentHit } from '../../src/ingest/index.js';
import { start } from '../../src/server/index.js';
import type { Running } from '../../src/server/index.js';

const CORPUS = path.resolve(import.meta.dirname, '../../docs/spikes/assets/corpus');
/** 形式ごとに、ファイルと、それを見つけるための検索語 */
const DOCUMENTS = [
  ['PDF', 'kaminokawa-04.pdf', '袋とじの作り方'],
  ['スキャンした PDF(OCR)', 'scan-kaminokawa-03.pdf', '工事契約に際しての留意事項'],
  ['画像(OCR)', 'fig-kakei-02.png', '家計調査結果の最近の動向'],
  ['Word', 'kochi-01.docx', '障害者を雇用していることを誓約する書類'],
  ['Excel', 'kochi-02.xlsx', 'リバーボランティア支援事業への参加実績'],
  ['旧形式の Excel', 'inashiki-08.xls', '工程表'],
  ['PowerPoint', 'mhlw-02.pptx', 'ハローワークの募集職種'],
  ['旧形式の Word', 'inashiki-07.doc', '工事の着手の届出'],
] as const;

const modelPath = process.env['FILETTO_TEST_MODEL_PATH'];

describe.skipIf(modelPath === undefined)('ネットワークを切った取り込みと検索', () => {
  let root: string;
  let running: Running;
  const lines: string[] = [];

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-offline-')));
    fs.mkdirSync(path.join(root, 'source'));
    for (const [, name] of DOCUMENTS) {
      fs.copyFileSync(path.join(CORPUS, name), path.join(root, 'source', name));
      fs.utimesSync(path.join(root, 'source', name), new Date(0), new Date(0));
    }
    const result = await start({
      env: {
        FILETTO_SOURCE_PATH: path.join(root, 'source'),
        FILETTO_LORE_PATH: path.join(root, 'lore'),
        FILETTO_TRASH_PATH: path.join(root, 'trash'),
        FILETTO_DERIVED_PATH: path.join(root, 'derived'),
        FILETTO_MODEL_PATH: modelPath,
      },
      stderr: { write: (text: string) => lines.push(text) },
      listen: false,
    });
    if (!result.ok) throw new Error(lines.join(''));
    running = result.running;
    await running.ingestion?.settled();
  }, 180_000);

  afterAll(async () => {
    await running?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('F-002/AC-11 このテストの間、外部のホストへ接続できない(前提の確認)', async () => {
    const outcome = await new Promise<string>((resolve) => {
      const socket = net.connect({ host: '1.1.1.1', port: 443, timeout: 3000 });
      socket.once('connect', () => resolve('connected'));
      socket.once('timeout', () => resolve('timeout'));
      socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
      socket.once('close', () => socket.destroy());
    });
    expect(outcome).not.toBe('connected');
  });

  it('F-002/AC-11 F-002/AC-12 埋め込みのモデルが使え、すべての文書を読み取れる', () => {
    expect(running.ingestion?.status()).toEqual({ phase: 'running', pending: 0, embedding: 'ready' });
    const processed = lines.filter((line) => line.includes('取り込み: '));
    expect(processed).toHaveLength(DOCUMENTS.length);
    expect(processed.filter((line) => !line.includes('状態 ok'))).toEqual([]);
    expect(lines.filter((line) => line.includes('失敗'))).toEqual([]);
  });

  it.each(DOCUMENTS)('F-002/AC-11 %s(%s)が「%s」で上位 3 件に入る', async (_format, name, query) => {
    const result = await running.ingestion?.search.search(query, { limit: 20 });
    const files = [...new Set((result?.hits ?? []).flatMap((hit: DocumentHit) => hit.paths))];
    expect(files.slice(0, 3)).toContain(name);
    // 埋め込みに失敗すると、全文検索だけで返って見つかってしまう。失敗の記録が無いことまで見る
    expect(lines.filter((line) => line.includes('失敗'))).toEqual([]);
  });
});
