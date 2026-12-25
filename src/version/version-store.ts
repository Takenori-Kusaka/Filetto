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

export interface CorruptedVersion {
  readonly fileKey: string;
  readonly versionId: string;
  /** hash-mismatch: 取り出せたが、内容のハッシュが保存時の記録と一致しない / unreadable: 取り出せない */
  readonly reason: 'hash-mismatch' | 'unreadable';
}

/** 保管領域の検証 1 回の結果(F-001 基準20・21・24) */
export interface VerificationReport {
  /** ISO 8601(UTC) */
  readonly startedAt: string;
  /** 照合したバージョンの数(保管済みで、消していないものの全数) */
  readonly checked: number;
  /** 検出したバージョン。無ければ空 */
  readonly corrupted: readonly CorruptedVersion[];
  /** 消した `.~loretemp` の、保管パスからの相対パス(区切りは `/`)。無ければ空 */
  readonly removedTemporary: readonly string[];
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
  /**
   * 保管領域を 1 回検証する。保管済みの各バージョンを取り出して SHA-256 を計算し、保存時に記録したハッシュと照合する。
   * 名前が `.~loretemp` で終わるファイルとディレクトリを、保管パスの下から消す。結果を記録に追記して返す。
   * 壊れたバージョンがあっても例外を投げない
   */
  verify(): Promise<VerificationReport>;
  /** これまでの検証の記録(古い順)。保管領域を開き直しても残る */
  verificationLog(): Promise<readonly VerificationReport[]>;
  close(): Promise<void>;
}

const FILE_KEY = /^[A-Za-z0-9_-]{1,128}$/;

/** fileKey は呼ぶ側が決める不透明な識別子。保管領域の中のファイル名に使うため、文字を限る */
export function assertFileKey(fileKey: string): void {
  if (typeof fileKey !== 'string' || !FILE_KEY.test(fileKey)) {
    throw new VersionStoreError('invalid-key', 'fileKey は [A-Za-z0-9_-] の 1〜128 文字で指定します');
  }
}
