/** 文書の検索と取得の入口(F-003)。REST と MCP が、同じ関数から同じ内容を返す */
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { SourceNotFoundError } from '../storage/index.js';
import type { SourceEntry, SourceRoot } from '../storage/index.js';
import type { FileKeys } from '../files/index.js';
import type { Ingestion, UnprocessedFile } from '../ingest/index.js';
import type { Judgement, Match } from '../index/index.js';
import type { NoteMessages } from '../config/note-messages.js';
import type { DocumentHit } from '../ingest/index.js';
import type { Body } from './body.js';
import { toBody } from './body.js';
import { locationOf, noteOf } from './locations.js';
import type { Location, Note } from './locations.js';

/** 内容を持つファイル。id は安定 ID で、名前・場所・内容が変わっても同じ */
export interface DocumentFile {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface DocumentCandidate {
  /** 抜粋(一致したチャンクの本文) */
  readonly text: string;
  readonly score: number;
  /** 内容の版。ファイルの識別子ではない(同じ内容のファイルは同じ値になり、内容が変わると変わる) */
  readonly revision: string;
  /** path の昇順。1 件以上 */
  readonly files: readonly DocumentFile[];
  /** 一致した部分の、原本内の場所 */
  readonly location: Location;
  readonly notes: readonly Note[];
  /** include に 'match' が在るときだけ */
  readonly match?: Match;
}

export interface SearchResult {
  /** text-only: 埋め込みを使えず、全文検索だけで返した */
  readonly mode: 'hybrid' | 'text-only';
  /** 起動してから最初の走査が済んでいない。在る文書が、候補にも未処理にも出ないことが在る */
  readonly preparing: boolean;
  readonly pending: number;
  readonly failed: number;
  /** 未処理と失敗のファイル(path の昇順)。設定した件数まで */
  readonly unprocessed: readonly UnprocessedFile[];
  /** include に 'match' が在るときだけ。検索語の言葉をすべて含む箇所が無く、意味もあまり近くない */
  readonly weak?: boolean;
  readonly hits: readonly DocumentCandidate[];
}

export interface DocumentText extends DocumentFile {
  readonly revision: string;
  /** unreadable: 読み取れなかった文字が在る */
  readonly status: 'ok' | 'unreadable';
  /** 全体の字数(コードポイント) */
  readonly totalCharacters: number;
  readonly start: number;
  readonly text: string;
}

export interface DocumentContent extends DocumentFile {
  readonly size: number;
  /** 原本のバイト列 */
  open(): Promise<Readable>;
  /** いまの内容の SHA-256 */
  contentHash(): Promise<string>;
}

export type DocumentErrorCode = 'not-found' | 'not-ready' | 'no-text' | 'changed' | 'text-too-large';

export class DocumentError extends Error {
  readonly code: DocumentErrorCode;
  /** 応答に添える値 */
  readonly details: { readonly reason?: string; readonly totalCharacters?: number };

  constructor(code: DocumentErrorCode, message: string, details: { readonly reason?: string; readonly totalCharacters?: number } = {}) {
    super(message);
    this.name = 'DocumentError';
    this.code = code;
    this.details = details;
  }
}

/** 求められたときだけ応答に足す項目の組 */
export const SEARCH_INCLUDES = ['match'] as const;

export interface SearchOptions {
  readonly limit?: number | undefined;
  readonly include?: readonly (typeof SEARCH_INCLUDES)[number][] | undefined;
}

export interface Documents {
  /** 点の高い順。limit の省略は 10 */
  search(query: string, options?: SearchOptions): Promise<SearchResult>;
  /** 抽出テキスト。start(0 始まり)から length 字。revision を渡すと、いまの内容の版と違うときに 'changed' */
  readText(id: string, options?: { readonly start?: number; readonly length?: number; readonly revision?: string }): Promise<DocumentText>;
  /** 原本。抽出の状態に依らず返す。purpose が 'preview' なら、表示用の内容を作るための読み出しで、取得の記録に数えない */
  readContent(id: string, options?: { readonly revision?: string; readonly purpose?: 'preview' }): Promise<DocumentContent>;
  /** 画面が該当箇所を表示したことの知らせ。ファイルが在ることだけを確かめる(記録は recordUses が行う) */
  view(id: string): Promise<void>;
}

const DEFAULT_LIMIT = 10;
/** 1 回の検索で返す候補の上限 */
export const MAXIMUM_SEARCH_LIMIT = 100;
/** 検索語の字数の上限(コードポイント) */
export const MAXIMUM_QUERY_LENGTH = 1000;

/** 空・空白だけ・長すぎる検索語を拒む */
export const isSearchable = (query: string): boolean => query.trim() !== '' && [...query].length <= MAXIMUM_QUERY_LENGTH;

export function openDocuments(options: {
  readonly ingestion: Pick<Ingestion, 'search' | 'preparing' | 'unprocessed' | 'document'>;
  readonly source: SourceRoot;
  readonly fileKeys: FileKeys;
  readonly unprocessedLimit: number;
  readonly textLimit: number;
  readonly messages: NoteMessages;
}): Documents {
  const { ingestion, source, fileKeys, textLimit, messages } = options;
  const fileOf = (path: string): DocumentFile => ({ id: fileKeys.assign(path), name: path.split('/').at(-1) ?? path, path });

  /** 識別子の指すファイル。原本に無ければ 'not-found' */
  const locate = async (id: string): Promise<{ readonly file: DocumentFile; readonly entry: SourceEntry }> => {
    const path = fileKeys.pathOf(id);
    const entry =
      path === undefined
        ? undefined
        : await source.stat(path).catch((error: unknown) => {
            if (error instanceof SourceNotFoundError) return undefined;
            throw error;
          });
    if (path === undefined || entry?.kind !== 'file') throw new DocumentError('not-found', '指されたファイルまたはディレクトリがありません');
    return { file: { id, name: entry.name, path }, entry };
  };

  /** 同じ内容の候補が続くので、本文は 1 回の検索につき 1 回だけ組み立てる */
  const describer = (): ((hit: DocumentHit) => Pick<DocumentCandidate, 'location' | 'notes'>) => {
    const known = new Map<string, { readonly body: Body; readonly remaining: readonly string[] }>();
    return (hit) => {
      let found = known.get(hit.contentHash);
      if (found === undefined) {
        const record = ingestion.document(hit.paths[0] as string)?.record;
        // 検索の間に内容が変わったら、前の内容の場所は指せない
        const current = record?.contentHash === hit.contentHash ? record : undefined;
        const glyph = current?.notes['glyph'] as { readonly remaining?: readonly { readonly char: string }[] } | undefined;
        found = { body: toBody(current?.segments ?? []), remaining: (glyph?.remaining ?? []).map(({ char }) => char) };
        known.set(hit.contentHash, found);
      }
      const { body, remaining } = found;
      const name = (hit.paths[0] as string).split('/').at(-1) as string;
      return { location: locationOf(body, hit.positions, messages), notes: hit.notes.map((code) => noteOf(code, name, body, remaining, messages)) };
    };
  };

  const hashOf = async (path: string): Promise<string> => {
    const hash = createHash('sha256');
    for await (const chunk of await source.openRead(path)) hash.update(chunk as Uint8Array);
    return hash.digest('hex');
  };

  const changed = (): DocumentError => new DocumentError('changed', '指定された版の後に、内容が変わりました');

  return Object.freeze({
    async readText(id: string, { start = 0, length, revision }: { readonly start?: number; readonly length?: number; readonly revision?: string } = {}): Promise<DocumentText> {
      const { file } = await locate(id);
      const document = ingestion.document(file.path);
      if (revision !== undefined && document !== undefined && document.file.contentHash !== revision) throw changed();
      if (document?.record === undefined) throw new DocumentError('not-ready', 'まだ読み取っていないファイルです');
      const { status, segments, notes } = document.record;
      if (status === 'failed' || status === 'unsupported') {
        const reason = status === 'unsupported' ? status : String(notes['reason'] ?? 'internal');
        throw new DocumentError('no-text', '抽出テキストの無いファイルです', { reason });
      }
      const { characters } = toBody(segments);
      const end = Math.min(characters.length, start + (length ?? characters.length));
      if (end - start > textLimit) {
        throw new DocumentError('text-too-large', `本文が、1 回に返せる ${textLimit} 字を超えます。範囲を指定してください`, { totalCharacters: characters.length });
      }
      return { ...file, revision: document.file.contentHash, status, totalCharacters: characters.length, start, text: characters.slice(start, end).join('') };
    },
    async readContent(id: string, { revision }: { readonly revision?: string } = {}): Promise<DocumentContent> {
      const { file, entry } = await locate(id);
      const contentHash = async (): Promise<string> => {
        const known = ingestion.document(file.path)?.file;
        const scanned = known !== undefined && known.size === entry.size && known.modifiedAt === entry.modifiedAt;
        // 走査の後に大きさか更新時刻が変わっていれば、いまの内容を読んで確かめる
        return scanned ? known.contentHash : hashOf(file.path);
      };
      if (revision !== undefined && (await contentHash()) !== revision) throw changed();
      return { ...file, size: entry.size, open: () => source.openRead(file.path), contentHash };
    },
    async view(id: string): Promise<void> {
      await locate(id);
    },
    async search(query: string, { limit = DEFAULT_LIMIT, include = [] }: SearchOptions = {}): Promise<SearchResult> {
      let mode: SearchResult['mode'] = 'hybrid';
      const judged: Judgement[] = [];
      const { hits } = await ingestion.search.search(query, { limit, onTextOnly: () => (mode = 'text-only'), onJudged: (judgement) => judged.push(judgement) });
      const judgement = include.includes('match') ? judged[0] : undefined;
      const unprocessed = ingestion.unprocessed();
      const describe = describer();
      const pending = unprocessed.filter((file) => file.reason === 'pending').length;
      return {
        mode,
        preparing: ingestion.preparing(),
        pending,
        failed: unprocessed.length - pending,
        unprocessed: unprocessed.slice(0, options.unprocessedLimit),
        ...(judgement === undefined ? {} : { weak: judgement.weak }),
        hits: hits.map((hit) => ({
          text: hit.text,
          score: hit.score,
          revision: hit.contentHash,
          files: hit.paths.map(fileOf),
          ...describe(hit),
          ...(judgement === undefined ? {} : { match: judgement.match(hit) }),
        })),
      };
    },
  });
}
