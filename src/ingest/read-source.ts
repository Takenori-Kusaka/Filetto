import { createHash } from 'node:crypto';
import type { SourceRoot } from '../storage/index.js';

/** 原本のファイルを全部読み、内容と SHA-256 を返す */
export async function readSource(source: SourceRoot, target: string): Promise<{ readonly content: Uint8Array; readonly contentHash: string }> {
  const chunks: Uint8Array[] = [];
  const hash = createHash('sha256');
  for await (const chunk of await source.openRead(target)) {
    chunks.push(chunk as Uint8Array);
    hash.update(chunk as Uint8Array);
  }
  return { content: new Uint8Array(Buffer.concat(chunks)), contentHash: hash.digest('hex') };
}
