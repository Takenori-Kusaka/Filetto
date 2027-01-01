import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/** Node cannot run the sources by itself: it only strips the types */
const RUN = `import { runnerImport } from 'vite'; await runnerImport(${JSON.stringify(path.join(import.meta.dirname, 'pending-head-process.ts'))}, { configFile: false, logLevel: 'error' });`;
/** The process ends within a few seconds unless it hangs */
const LIMIT_MS = 20_000;

describe('読み取り待ちの先頭のファイルへの操作', () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-pending-head-')));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each([
    { label: '削除', operation: 'delete', between: 2, found: ['reading.txt', 'rest.txt'] },
    { label: '移動', operation: 'move', between: 3, found: ['moved.txt', 'reading.txt', 'rest.txt'] },
  ])(
    'F-007/AC-2 次に読む番のファイルの $label の後も、サーバーは応え続け、残りが読み取られて準備中が 0 に戻る',
    async ({ operation, between, found }) => {
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', RUN, '--', root, operation], { timeout: LIMIT_MS, killSignal: 'SIGKILL' });
      expect(JSON.parse(stdout.trim().split('\n').at(-1) ?? '')).toEqual({ before: 3, between, after: 0, found });
    },
    LIMIT_MS + 10_000,
  );
});
