/**
 * 全文検索の索引(F-002 基準18・21・40)。
 * 単語に分けた結果を SQLite に保存し、起動のときに読み直して、メモリの上の転置索引で BM25 を計算する。
 */
import { randomUUID } from 'node:crypto';
import type { Position } from '../derived/index.js';
import type { Ledger } from '../ledger/index.js';
import { pack, unpack } from '../support/packed.js';
import { openChangeDetector } from './change-detector.js';
import type { Chunk } from './chunks.js';
import type { Tokenizer } from './tokenizer.js';

export interface TextHit {
  readonly contentHash: string;
  readonly ordinal: number;
  readonly score: number;
  readonly text: string;
  readonly positions: readonly Position[];
}

/** 索引の境界。実装(BM25、SQLite)は、この型の外へ出さない */
export interface TextIndex {
  /** その内容のチャンクを加える。同じ contentHash が在れば丸ごと置き換える */
  add(contentHash: string, chunks: readonly Chunk[]): void;
  /** 消した場合 true、無ければ false */
  remove(contentHash: string): boolean;
  has(contentHash: string): boolean;
  /** そのチャンクの本文と位置。無ければ undefined */
  chunk(contentHash: string, ordinal: number): { readonly text: string; readonly positions: readonly Position[] } | undefined;
  /** 点の高い順。当たらないチャンクは返さない */
  search(query: string, options?: { readonly limit?: number; readonly only?: ReadonlySet<string> }): readonly TextHit[];
}

/** チャンクを 1 つに決める値 */
export const chunkKey = (hit: { readonly contentHash: string; readonly ordinal: number }): string => `${hit.contentHash}:${hit.ordinal}`;

/** ほかのプロセスと同じデータベースを使う索引 */
export interface SharedTextIndex extends TextIndex {
  /** 検索語の言葉をすべて含むチャンク(chunkKey の値)。言葉の無い検索語では空 */
  withAllWords(query: string, only?: ReadonlySet<string>): ReadonlySet<string>;
  /**
   * 空白で区切った検索語の文字の並びを、そのままの形ですべて含むチャンク。withAllWords で見つかるものは除く。
   * 「高知県知事」が「高知」と「県知事」に分かれて、「高知県」で見つからない、といった区切りの食い違いを補う
   */
  withSamePhrase(query: string, only?: ReadonlySet<string>): readonly { readonly contentHash: string; readonly ordinal: number }[];
  /** ほかのプロセスが保存した変更を、メモリの索引へ取り込む。変更が無ければ何もしない */
  sync(): void;
}

const K1 = 1.5;
const B = 0.75;
const DEFAULT_LIMIT = 20;

/** 空白で単語を区切る文字と、数字 */
const SPACED = '[\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{N}]';
const GAP = new RegExp(`(?<=${SPACED})\\s+(?=${SPACED})|(\\s+)`, 'gu');
/** 比べるための形。PDF の改行などで離れた文字もつなげる。英字などの単語の間の空白は残す */
const phraseOf = (text: string): string => text.normalize('NFKC').toLowerCase().replace(GAP, (_all, joined?: string) => (joined === undefined ? ' ' : ''));
/** 英字や数字の途中からは当てない(photo で exifphoto を見つけない)。日本語は途中からでも当てる */
const phrasePattern = (phrase: string): RegExp => {
  const edge = new RegExp(`^${SPACED}`, 'u');
  const start = edge.test(phrase) ? `(?<!${SPACED})` : '';
  const end = edge.test([...phrase].at(-1) ?? '') ? `(?!${SPACED})` : '';
  return new RegExp(`${start}${phrase.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&')}${end}`, 'u');
};
/** word が phrase を含むか、phrase の始まりに重なるか。phrase の在る所には、こうなる単語が在る */
const coversStart = (word: string, phrase: string): boolean => {
  if (word.includes(phrase)) return true;
  for (let length = Math.min(word.length, phrase.length); length > 0; length -= 1) if (word.endsWith(phrase.slice(0, length))) return true;
  return false;
};

const SCHEMA: readonly string[] = [
  'CREATE TABLE indexed(content_hash TEXT PRIMARY KEY)',
  `CREATE TABLE chunks(
    content_hash TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    content BLOB NOT NULL,
    PRIMARY KEY(content_hash, ordinal)
  )`,
  // 保存し直すたびに変わる値。ほかのプロセスが、読み直すものを見分ける
  "ALTER TABLE indexed ADD COLUMN generation TEXT NOT NULL DEFAULT ''",
];

interface Row {
  content_hash: string;
  ordinal: number;
  content: Uint8Array;
}

/** 圧縮して保存する、チャンク 1 つの中身 */
interface StoredChunk {
  readonly text: string;
  readonly positions: readonly Position[];
  readonly tokens: readonly string[];
}

interface Entry {
  readonly contentHash: string;
  readonly ordinal: number;
  /** 単語の数 */
  readonly length: number;
  readonly words: Iterable<string>;
}

export function openTextIndex(options: { readonly ledger: Ledger; readonly tokenizer: Tokenizer }): SharedTextIndex {
  const { ledger, tokenizer } = options;
  ledger.migrate('text-index', SCHEMA);

  /** 単語 → それを含むチャンクと、出る回数 */
  const postings = new Map<string, Map<Entry, number>>();
  const entries = new Map<string, Entry[]>();
  let count = 0;
  let totalLength = 0;

  const load = (contentHash: string, ordinal: number, tokens: readonly string[]): void => {
    const words = new Set(tokens);
    const entry: Entry = { contentHash, ordinal, length: tokens.length, words };
    for (const token of tokens) {
      let posting = postings.get(token);
      if (posting === undefined) postings.set(token, (posting = new Map()));
      posting.set(entry, (posting.get(entry) ?? 0) + 1);
    }
    const own = entries.get(contentHash);
    if (own === undefined) entries.set(contentHash, [entry]);
    else own.push(entry);
    count += 1;
    totalLength += entry.length;
  };
  const unload = (contentHash: string): void => {
    for (const entry of entries.get(contentHash) ?? []) {
      for (const word of entry.words) {
        const posting = postings.get(word);
        posting?.delete(entry);
        if (posting?.size === 0) postings.delete(word);
      }
      count -= 1;
      totalLength -= entry.length;
    }
    entries.delete(contentHash);
  };

  /** メモリに在る内容と、その世代 */
  const generations = new Map<string, string>();
  const changes = openChangeDetector(ledger);
  const sync = (): void => {
    if (!changes.changed()) return;
    const stored = new Map(ledger.all<{ content_hash: string; generation: string }>('SELECT content_hash, generation FROM indexed').map((row) => [row.content_hash, row.generation]));
    for (const contentHash of [...generations.keys()]) {
      if (stored.get(contentHash) === generations.get(contentHash)) continue;
      unload(contentHash);
      generations.delete(contentHash);
    }
    for (const [contentHash, generation] of stored) {
      if (generations.has(contentHash)) continue;
      for (const row of ledger.all<Row>('SELECT content_hash, ordinal, content FROM chunks WHERE content_hash = ? ORDER BY ordinal', contentHash)) {
        load(contentHash, row.ordinal, (unpack(row.content) as StoredChunk).tokens);
      }
      generations.set(contentHash, generation);
    }
  };
  sync();

  const has = (contentHash: string): boolean => ledger.get('SELECT 1 FROM indexed WHERE content_hash = ?', contentHash) !== undefined;
  const erase = (contentHash: string): void => {
    ledger.run('DELETE FROM chunks WHERE content_hash = ?', contentHash);
    ledger.run('DELETE FROM indexed WHERE content_hash = ?', contentHash);
  };

  const chunk = (contentHash: string, ordinal: number): { readonly text: string; readonly positions: readonly Position[] } | undefined => {
    const row = ledger.get<{ content: Uint8Array }>('SELECT content FROM chunks WHERE content_hash = ? AND ordinal = ?', contentHash, ordinal);
    if (row === undefined) return undefined;
    const { text, positions } = unpack(row.content) as StoredChunk;
    return { text, positions };
  };

  const withAllWords = (query: string, only?: ReadonlySet<string>): ReadonlySet<string> => {
    const [first, ...others] = [...new Set(tokenizer.tokens(query))].map((token) => postings.get(token));
    if (first === undefined) return new Set();
    const matched = [...first.keys()].filter((entry) => (only === undefined || only.has(entry.contentHash)) && others.every((posting) => posting?.has(entry) === true));
    return new Set(matched.map(chunkKey));
  };

  return Object.freeze({
    has,
    chunk,
    sync,
    withAllWords,
    withSamePhrase(query: string, only?: ReadonlySet<string>): readonly { readonly contentHash: string; readonly ordinal: number }[] {
      const phrases = query.split(/\s+/).map(phraseOf).filter((phrase) => phrase !== '');
      const [start] = phrases;
      if (start === undefined) return [];
      const known = withAllWords(query, only);
      const patterns = phrases.map(phrasePattern);
      // 本文を読むのは重いので、先に単語の索引で絞る
      const found = new Set<Entry>();
      for (const [word, posting] of postings) {
        if (!coversStart(word, start)) continue;
        for (const entry of posting.keys()) if ((only === undefined || only.has(entry.contentHash)) && !known.has(chunkKey(entry))) found.add(entry);
      }
      return [...found].filter(({ contentHash, ordinal }) => {
        const text = phraseOf(chunk(contentHash, ordinal)?.text ?? '');
        return patterns.every((pattern) => pattern.test(text));
      });
    },
    add(contentHash: string, chunks: readonly Chunk[]): void {
      const analyzed = chunks.map((chunk) => ({ chunk, tokens: tokenizer.tokens(chunk.text) }));
      const generation = randomUUID();
      ledger.transaction(() => {
        erase(contentHash);
        ledger.run('INSERT INTO indexed(content_hash, generation) VALUES(?, ?)', contentHash, generation);
        for (const { chunk, tokens } of analyzed) {
          const stored: StoredChunk = { text: chunk.text, positions: chunk.positions, tokens };
          ledger.run('INSERT INTO chunks(content_hash, ordinal, content) VALUES(?, ?, ?)', contentHash, chunk.ordinal, pack(stored));
        }
      });
      // 保存できてから、メモリの側を替える
      unload(contentHash);
      for (const { chunk, tokens } of analyzed) load(contentHash, chunk.ordinal, tokens);
      generations.set(contentHash, generation);
    },
    remove(contentHash: string): boolean {
      if (!has(contentHash)) return false;
      ledger.transaction(() => erase(contentHash));
      unload(contentHash);
      generations.delete(contentHash);
      return true;
    },
    search(query: string, searchOptions: { readonly limit?: number; readonly only?: ReadonlySet<string> } = {}): readonly TextHit[] {
      const { limit = DEFAULT_LIMIT, only } = searchOptions;
      const averageLength = totalLength / count;
      const scores = new Map<Entry, number>();
      for (const token of tokenizer.tokens(query)) {
        const posting = postings.get(token);
        if (posting === undefined) continue;
        const idf = Math.log(1 + (count - posting.size + 0.5) / (posting.size + 0.5));
        for (const [entry, frequency] of posting) {
          if (only !== undefined && !only.has(entry.contentHash)) continue;
          const score = (idf * frequency) / (frequency + K1 * (1 - B + (B * entry.length) / averageLength));
          scores.set(entry, (scores.get(entry) ?? 0) + score);
        }
      }
      return [...scores]
        .sort(([a, scoreA], [b, scoreB]) => scoreB - scoreA || (a.contentHash < b.contentHash ? -1 : a.contentHash > b.contentHash ? 1 : a.ordinal - b.ordinal))
        .slice(0, limit)
        .flatMap(([{ contentHash, ordinal }, score]) => {
          const found = chunk(contentHash, ordinal);
          return found === undefined ? [] : [{ contentHash, ordinal, score, ...found }];
        });
    },
  });
}
