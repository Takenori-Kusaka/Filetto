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
const SCHEMA: readonly string[] = [
  'CREATE TABLE trash_contents(id TEXT PRIMARY KEY, content_hash TEXT NOT NULL)',
  // フォルダーの項目は、中のファイルの数だけ値を持つ(空白区切り。空のフォルダーは空文字)。前の版の値は 1 つだけの形として、そのまま使える
  'ALTER TABLE trash_contents RENAME COLUMN content_hash TO content_hashes',
];

/** 項目の実体のファイル。フォルダーなら、中の全部(リンクは見ない) */
function filesOf(entity: string): string[] {
  if (!fs.lstatSync(entity).isDirectory()) return [entity];
  return fs.readdirSync(entity, { recursive: true, withFileTypes: true }).flatMap((entry) => (entry.isFile() ? [path.join(entry.parentPath, entry.name)] : []));
}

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
      const items = ledger.all<{ id: string; content_hashes: string | null }>('SELECT id, content_hashes FROM trash_items LEFT JOIN trash_contents USING(id)');
      const found = new Set<string>();
      for (const item of items) {
        let contentHashes = item.content_hashes;
        if (contentHashes === null) {
          try {
            const hashes: string[] = [];
            for (const file of filesOf(path.join(options.trashPath, item.id))) hashes.push(await hashOf(file));
            contentHashes = hashes.join(' ');
          } catch {
            return undefined;
          }
          ledger.run('INSERT OR REPLACE INTO trash_contents(id, content_hashes) VALUES(?, ?)', item.id, contentHashes);
        }
        for (const contentHash of contentHashes.split(' ')) if (contentHash !== '') found.add(contentHash);
      }
      return found;
    },
  });
}
