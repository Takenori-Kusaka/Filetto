/** ゴミ箱に在る内容の SHA-256(F-002 基準5・35)。派生物を消してよいかの判断に使う */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import type { Ledger } from '../ledger/index.js';

export interface TrashedContents {
  /** ゴミ箱の項目の内容の SHA-256。1 つでも分からない(読めない)ものが在れば undefined */
  hashes(): Promise<ReadonlySet<string> | undefined>;
}

// ゴミ箱の実体は、入れた後に書き換わらない。一度計算した値を覚えておく
const SCHEMA: readonly string[] = ['CREATE TABLE trash_contents(id TEXT PRIMARY KEY, content_hash TEXT NOT NULL)'];

async function hashOf(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Uint8Array);
  return hash.digest('hex');
}

export function openTrashedContents(options: { readonly trashPath: string; readonly ledger: Ledger }): TrashedContents {
  const { ledger } = options;
  ledger.migrate('trash-contents', SCHEMA);
  return Object.freeze({
    async hashes(): Promise<ReadonlySet<string> | undefined> {
      ledger.run('DELETE FROM trash_contents WHERE id NOT IN (SELECT id FROM trash_items)');
      const items = ledger.all<{ id: string; content_hash: string | null }>('SELECT id, content_hash FROM trash_items LEFT JOIN trash_contents USING(id)');
      const found = new Set<string>();
      for (const item of items) {
        let contentHash = item.content_hash;
        if (contentHash === null) {
          try {
            contentHash = await hashOf(path.join(options.trashPath, item.id));
          } catch {
            return undefined;
          }
          ledger.run('INSERT OR REPLACE INTO trash_contents(id, content_hash) VALUES(?, ?)', item.id, contentHash);
        }
        found.add(contentHash);
      }
      return found;
    },
  });
}
