import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openLedger } from '../../src/ledger/index.js';
import type { Ledger } from '../../src/ledger/index.js';

describe('number に収まらない rowid', () => {
  let tempRoot: string;
  let ledger: Ledger;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-large-rowid-'));
    ledger = openLedger({ path: path.join(tempRoot, 'ledger.db') });
    ledger.migrate('items', ['CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT)']);
  });

  afterEach(() => {
    ledger.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // MAX_SAFE_INTEGER + 1, the largest and the smallest rowid of SQLite
  it.each(['9007199254740992', '9223372036854775807', '-9223372036854775808'])('run は、rowid が %s でも例外を投げず、changes に number の 1 を返す', (id) => {
    expect(Number.isSafeInteger(Number(id))).toBe(false);

    expect(ledger.run(`INSERT INTO items(id, name) VALUES(${id}, ?)`, '契約')).toEqual({ changes: 1 });

    // As text: the value itself does not fit in a number
    expect(ledger.all('SELECT CAST(id AS TEXT) AS id, name FROM items')).toEqual([{ id, name: '契約' }]);
    // The last rowid of the connection stays large for the statements after it
    expect(ledger.run('UPDATE items SET name = ?', '請求')).toEqual({ changes: 1 });
    expect(ledger.run('DELETE FROM items')).toEqual({ changes: 1 });
  });
});
