// Run by pending-head.test.ts in a process of its own: an endless loop here blocks the timers too, so only another process can end it.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { start } from '../../src/server/index.js';

const [root = '', operation = ''] = process.argv.slice(-2);
fs.mkdirSync(path.join(root, 'source'));
let release!: () => void;
const released = new Promise<void>((resolve) => (release = resolve));

const result = await start({
  env: {
    FILETTO_SOURCE_PATH: path.join(root, 'source'),
    FILETTO_LORE_PATH: path.join(root, 'lore'),
    FILETTO_TRASH_PATH: path.join(root, 'trash'),
    FILETTO_DERIVED_PATH: path.join(root, 'derived'),
  },
  stderr: process.stderr,
  listen: false,
  ingestion: {
    scanIntervalMs: 3_600_000,
    parts: {
      openExtractor: () => ({
        versions: { extractor: 'fake 1' },
        extract: async ({ content }) => {
          const text = Buffer.from(content).toString('latin1');
          if (text.startsWith('hold')) await released;
          return { status: 'ok', segments: [{ text, position: { kind: 'order', index: 1 } }], usedOcr: false, durationMs: 1 };
        },
        close: async () => undefined,
      }),
      ensureModelFiles: async () => ({ status: 'unavailable', message: 'no model in this test' }),
      openTokenizer: async () => ({ versions: { tokenizer: 'words 1' }, tokens: (text) => text.split(/\s+/).filter((word) => word !== '') }),
    },
  },
});
if (!result.ok) throw new Error(`exitCode ${result.exitCode}`);
const { running } = result;
await running.ingestion?.settled();

async function call(method: string, target: string, body?: string, type = 'application/json'): Promise<Record<string, unknown>> {
  const response = await running.handle(new Request(`http://localhost${target}`, body === undefined ? { method } : { method, body, headers: { 'content-type': type } }));
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${target}: ${response.status} ${text}`);
  return JSON.parse(text) as Record<string, unknown>;
}

// The first one is being read and holds the queue, so 'head.txt' is the one that is read next
for (const [name, content] of [['reading.txt', 'hold word'], ['head.txt', 'head word'], ['rest.txt', 'rest word']] as const) {
  await call('POST', `/api/files/content?path=${name}`, content, 'application/octet-stream');
}
const before = (await call('GET', '/api/readiness'))['pending'];
if (operation === 'delete') await call('DELETE', '/api/files?path=head.txt');
else await call('POST', '/api/files/move', JSON.stringify({ from: 'head.txt', to: 'moved.txt' }));
const between = (await call('GET', '/api/readiness'))['pending'];
release();

let after: unknown;
let asked = 0;
do {
  await new Promise((resolve) => setTimeout(resolve, 20));
  await call('GET', '/api/health');
  after = (await call('GET', '/api/readiness'))['pending'];
  asked += 1;
} while (after !== 0 && asked < 250);

const { hits } = (await call('GET', '/api/search?q=word')) as { hits: { files: { path: string }[] }[] };
const found = hits.flatMap((hit) => hit.files.map((file) => file.path)).sort();
await running.close();
console.log(JSON.stringify({ before, between, after, found }));
