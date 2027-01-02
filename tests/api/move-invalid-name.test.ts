// ファイルの名前の変更と移動で、Windows で使えない名前を新しく付けようとしたとき(F-007 基準 34)の、REST と MCP の試験
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/index.js';
import { openFileMover } from '../../src/files/index.js';
import { openHistory } from '../../src/history/index.js';
import type { History } from '../../src/history/index.js';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';
import { createMcpServer } from '../../src/mcp/index.js';
import { openSourceRoot } from '../../src/storage/index.js';
import { openTrash } from '../../src/trash/index.js';

const CONTENT = 'content of docs/a.txt\n';
const REFUSED = [
  ['記号', 'docs/a?b.txt'],
  ['記号(移動)', 'archive/a:b.txt'],
  ['制御文字', 'docs/a\u0001b.txt'],
  ['末尾の .', 'docs/a.txt.'],
  ['末尾の空白', 'docs/a.txt '],
  ['予約名', 'docs/CON'],
  ['拡張子の付いた予約名', 'archive/com0.txt'],
  ['新しく作られる途中のフォルダー', 'new/a|b/a.txt'],
] as const;

interface Failure {
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
}

describe('使えない名前への、ファイルの名前の変更と移動(REST と MCP)', () => {
  let tempRoot: string;
  let sourceDir: string;
  let ledger: Ledger;
  let history: History;
  let app: Hono;
  let client: Client;
  let server: ReturnType<typeof createMcpServer>;

  const sourceFile = (relative: string): string => path.join(sourceDir, ...relative.split('/'));
  const names = (): string[] => fs.readdirSync(sourceDir, { recursive: true }).map(String).sort();

  async function post(from: string, to: string): Promise<Response> {
    return await app.request('/api/files/move', { method: 'POST', headers: { host: '127.0.0.1:8787', 'content-type': 'application/json' }, body: JSON.stringify({ from, to }) });
  }

  function expectUntouched(before: readonly string[]): void {
    expect(names()).toEqual(before);
    expect(fs.readFileSync(sourceFile('docs/a.txt'), 'utf8')).toBe(CONTENT);
    expect(history.list()).toEqual([]);
  }

  beforeEach(async () => {
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-move-name-api-')));
    sourceDir = path.join(tempRoot, 'source');
    for (const folder of ['source/docs', 'source/archive', 'trash', 'ledger']) fs.mkdirSync(path.join(tempRoot, folder), { recursive: true });
    fs.writeFileSync(sourceFile('docs/a.txt'), CONTENT);
    ledger = openLedger({ path: path.join(tempRoot, 'ledger', 'ledger.db') });
    history = openHistory({ ledger });
    const source = await openSourceRoot(sourceDir);
    const mover = openFileMover({ source, history });
    const trash = await openTrash({ source, trashPath: path.join(tempRoot, 'trash'), ledger, history });
    app = createApp({ source, mover, history, trash });
    server = createMcpServer({ trash, mover, retention: { kind: 'unlimited' } });
    client = new Client({ name: 'filetto-test-client', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each(REFUSED)('F-007/AC-34 REST: %s(%j)は 400(invalid-name)で、何も変えない', async (_label, to) => {
    const before = names();
    const response = await post('docs/a.txt', to);
    const body = (await response.json()) as Failure;
    expect({ status: response.status, code: body.error?.code }).toEqual({ status: 400, code: 'invalid-name' });
    expect(typeof body.error?.message).toBe('string');
    expectUntouched(before);
  });

  it.each(REFUSED)('F-007/AC-34 MCP の move_file: %s(%j)は isError で invalid-name を返し、何も変えない', async (_label, to) => {
    const before = names();
    const result = await client.callTool({ name: 'move_file', arguments: { from: 'docs/a.txt', to } });
    const { error } = (result.structuredContent ?? {}) as Failure;
    expect({ isError: result.isError, code: error?.code }).toEqual({ isError: true, code: 'invalid-name' });
    expect(typeof error?.message).toBe('string');
    expectUntouched(before);
  });

  // Windows cannot hold these files
  it.skipIf(process.platform === 'win32')('F-007/AC-34 既に在る使えない名前のファイルを、REST でも MCP でも、同じ名前で移せ、使える名前へ変えられる', async () => {
    fs.writeFileSync(sourceFile('docs/a?b.txt'), 'odd');
    expect((await post('docs/a?b.txt', 'archive/a?b.txt')).status).toBe(200);
    const moved = await client.callTool({ name: 'move_file', arguments: { from: 'archive/a?b.txt', to: 'docs/a?b.txt' } });
    expect(moved.isError ?? false).toBe(false);
    expect((await post('docs/a?b.txt', 'docs/good.txt')).status).toBe(200);
    expect(names()).not.toContain(path.join('docs', 'a?b.txt'));
    expect(fs.readFileSync(sourceFile('docs/good.txt'), 'utf8')).toBe('odd');
  });
});
