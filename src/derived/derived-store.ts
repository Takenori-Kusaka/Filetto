/**
 * 派生物の置き場(F-002 基準1・2・4・6)。
 * 内容の SHA-256 を主キーに、抽出テキスト・原本内の位置・処理の記録を持つ。
 * 丸ごと消しても原本から作り直せるものだけを置く(ゴミ箱・履歴の台帳とは別のファイルにする)。
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { openLedger } from '../ledger/index.js';
import type { Ledger } from '../ledger/index.js';
import { pack, unpack } from '../support/packed.js';

/** 原本内の位置。kind は形式ごとの表現の名前 */
export interface Position {
  readonly kind: string;
  readonly [field: string]: string | number | readonly number[];
}

export interface Segment {
  readonly text: string;
  /** 取得できなかったときは null(推定した位置を入れない) */
  readonly position: Position | null;
  /** 直前の segment と同じ段落の続き。続きでなければ欄が無い */
  readonly continues?: true;
}

export type DerivedStatus = 'ok' | 'unreadable' | 'failed' | 'unsupported';

export interface DerivedRecord {
  /** 内容の SHA-256(16 進の小文字 64 桁) */
  readonly contentHash: string;
  readonly status: DerivedStatus;
  /** 読む順 */
  readonly segments: readonly Segment[];
  /** 使った道具の版 */
  readonly versions: Readonly<Record<string, string>>;
  /** 処理の記録(JSON にできる値) */
  readonly notes: Readonly<Record<string, unknown>>;
  /** ISO 8601(UTC) */
  readonly processedAt: string;
}

export interface DerivedStore {
  /** 同じ contentHash が在れば置き換える */
  put(record: Omit<DerivedRecord, 'processedAt'>): void;
  get(contentHash: string): DerivedRecord | undefined;
  has(contentHash: string): boolean;
  /** 保存済みの contentHash(昇順) */
  hashes(): readonly string[];
  /** 保存済みの内容ごとの状態。reason は失敗の種別(本文を読み出さないので、件数が多くても軽い) */
  outcomes(): ReadonlyMap<string, { readonly status: DerivedStatus; readonly reason?: string }>;
  /** 消した場合 true、無ければ false */
  delete(contentHash: string): boolean;
  close(): void;
  /** 同じ SQLite のファイル。索引など、原本から作り直せるものを一緒に置くために使う */
  readonly ledger: Ledger;
}

export class DerivedStoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DerivedStoreError';
  }
}

const FILE_NAME = 'derived.db';
const HASH = /^[0-9a-f]{64}$/;
const SCHEMA: readonly string[] = [
  `CREATE TABLE derived(
    content_hash TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    segments BLOB NOT NULL,
    versions TEXT NOT NULL,
    notes TEXT NOT NULL,
    processed_at TEXT NOT NULL
  )`,
];

interface Row {
  content_hash: string;
  status: DerivedStatus;
  segments: Uint8Array;
  versions: string;
  notes: string;
  processed_at: string;
}

export function contentHashOf(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

function open(derivedPath: string): Ledger {
  try {
    fs.mkdirSync(derivedPath, { recursive: true });
    const ledger = openLedger({ path: path.join(derivedPath, FILE_NAME) });
    ledger.migrate('derived', SCHEMA);
    return ledger;
  } catch (error) {
    throw new DerivedStoreError(`派生物の置き場を開けません: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function openDerivedStore(options: { derivedPath: string; clock?: () => Date }): DerivedStore {
  const clock = options.clock ?? (() => new Date());
  const ledger = open(options.derivedPath);

  return Object.freeze({
    ledger,
    put(record: Omit<DerivedRecord, 'processedAt'>): void {
      if (!HASH.test(record.contentHash)) throw new DerivedStoreError('内容のハッシュが SHA-256 の形ではありません');
      if (record.segments.some((segment) => typeof segment.text !== 'string')) throw new DerivedStoreError('抽出テキストが文字列ではありません');
      ledger.run(
        `INSERT INTO derived(content_hash, status, segments, versions, notes, processed_at) VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(content_hash) DO UPDATE SET status = excluded.status, segments = excluded.segments,
           versions = excluded.versions, notes = excluded.notes, processed_at = excluded.processed_at`,
        record.contentHash,
        record.status,
        pack(record.segments),
        JSON.stringify(record.versions),
        JSON.stringify(record.notes),
        clock().toISOString(),
      );
    },
    get(contentHash: string): DerivedRecord | undefined {
      const row = ledger.get<Row>('SELECT * FROM derived WHERE content_hash = ?', contentHash);
      if (row === undefined) return undefined;
      return {
        contentHash: row.content_hash,
        status: row.status,
        segments: unpack(row.segments) as Segment[],
        versions: JSON.parse(row.versions) as Record<string, string>,
        notes: JSON.parse(row.notes) as Record<string, unknown>,
        processedAt: row.processed_at,
      };
    },
    has(contentHash: string): boolean {
      return ledger.get('SELECT 1 FROM derived WHERE content_hash = ?', contentHash) !== undefined;
    },
    hashes(): readonly string[] {
      return ledger.all<{ content_hash: string }>('SELECT content_hash FROM derived ORDER BY content_hash').map((row) => row.content_hash);
    },
    outcomes(): ReadonlyMap<string, { readonly status: DerivedStatus; readonly reason?: string }> {
      const rows = ledger.all<{ content_hash: string; status: DerivedStatus; reason: string | null }>("SELECT content_hash, status, json_extract(notes, '$.reason') AS reason FROM derived");
      return new Map(rows.map((row) => [row.content_hash, { status: row.status, ...(typeof row.reason === 'string' ? { reason: row.reason } : {}) }]));
    },
    delete(contentHash: string): boolean {
      return ledger.transaction(() => {
        if (ledger.get('SELECT 1 FROM derived WHERE content_hash = ?', contentHash) === undefined) return false;
        ledger.run('DELETE FROM derived WHERE content_hash = ?', contentHash);
        return true;
      });
    },
    close(): void {
      ledger.close();
    },
  });
}
