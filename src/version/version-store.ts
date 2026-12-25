/**
 * バージョン保管の境界(F-001 基準17)。
 * 保管の実装(Lore)の型・イベント・エラーは、この境界の外へ出さない。外へ出る失敗は VersionStoreError だけ。
 */

export interface VersionRecord {
  /** そのファイルの中で一意 */
  readonly versionId: string;
  readonly fileKey: string;
  /** 内容の SHA-256(16 進の小文字 64 桁)。F-001 基準23 */
  readonly contentHash: string;
  /** バイト数 */
  readonly size: number;
  /** ISO 8601(UTC) */
  readonly savedAt: string;
}

export type VersionStoreErrorCode = 'not-found' | 'invalid-key' | 'unavailable' | 'failed';

export class VersionStoreError extends Error {
  readonly code: VersionStoreErrorCode;

  constructor(code: VersionStoreErrorCode, message: string) {
    super(message);
    this.name = 'VersionStoreError';
    this.code = code;
  }
}

export interface VersionStore {
  /** ファイルの今の内容を 1 つのバージョンとして保管する。内容が変わるたびに呼ぶ(最初の内容も保管するので、上書きの前の内容は必ずバージョンとして残る) */
  save(fileKey: string, content: Uint8Array): Promise<VersionRecord>;
  /** そのファイルの保管済みのバージョン。保管した順(古い順)。無ければ空の配列 */
  list(fileKey: string): Promise<readonly VersionRecord[]>;
  /** バージョンの内容。無いファイル・無いバージョンは VersionStoreError(code: 'not-found') */
  read(fileKey: string, versionId: string): Promise<Uint8Array>;
  /** そのファイルの保管済みのすべてのバージョンを消す。消した数を返す。ほかのファイルのバージョンには触れない */
  deleteAll(fileKey: string): Promise<number>;
  close(): Promise<void>;
}

const FILE_KEY = /^[A-Za-z0-9_-]{1,128}$/;

/** fileKey は呼ぶ側が決める不透明な識別子。保管領域の中のファイル名に使うため、文字を限る */
export function assertFileKey(fileKey: string): void {
  if (typeof fileKey !== 'string' || !FILE_KEY.test(fileKey)) {
    throw new VersionStoreError('invalid-key', 'fileKey は [A-Za-z0-9_-] の 1〜128 文字で指定します');
  }
}
