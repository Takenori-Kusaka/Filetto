import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lore } from '@lore-vcs/sdk';
import { LoreEventTag } from '@lore-vcs/sdk/types/enums';
import { openLedger } from '../../ledger/index.js';
import type { Ledger } from '../../ledger/index.js';
import { assertFileKey, VersionStoreError } from '../version-store.js';
import type { CorruptedVersion, VerificationReport, VersionRecord, VersionStore } from '../version-store.js';

/**
 * Lore(JavaScript の SDK、オフライン)による VersionStore の実装(ADR-0004 決定3)。
 *
 * 置き方:
 *   <storagePath>/repo/           Lore のリポジトリ。files/<fileKey> に、ファイルごとの最新の内容を写してコミットする
 *   <storagePath>/filetto.db      Filetto の台帳(ADR-0006。node:sqlite)。バージョンの一覧・内容のハッシュ・Lore の中の所在と、
 *                                 保管領域の検証の記録を持つ
 *
 * 以前の形式(<storagePath>/ledger.jsonl と verification.jsonl。追記だけの JSONL)が在れば、開くときに台帳へ取り込み、
 * 元のファイルの名前の末尾へ `.imported` を付ける。取り込み済みであることは台帳が覚える。
 *
 * Lore の型・イベント・エラーは、このファイルの外へ出さない(F-001 基準17)。
 * Lore の検証は内容の破損を検出しない(S0-023)ため、内容のハッシュは保存のときに Filetto の側で計算して台帳に持つ(基準23)。
 */

interface LedgerSave {
  readonly op: 'save';
  readonly fileKey: string;
  readonly versionId: string;
  readonly contentHash: string;
  readonly size: number;
  readonly savedAt: string;
  /** Lore のリビジョンの番号(取り出しに使う) */
  readonly revision: string;
  /** Lore の中の内容の所在(<hash>-<context>。削除に使う) */
  readonly address: string;
}

interface LedgerDelete {
  readonly op: 'delete';
  readonly fileKey: string;
  readonly deletedAt: string;
}

type LedgerEntry = LedgerSave | LedgerDelete;

interface FileState {
  /** 保管済み(消していない)のバージョン。古い順 */
  versions: LedgerSave[];
  /** これまでに振った versionId の数(消した後も戻さない) */
  issued: number;
}

interface VersionRow {
  file_key: string;
  version_id: string;
  content_hash: string;
  size: number;
  saved_at: string;
  revision: string;
  address: string;
}

const SCHEMA: readonly string[] = [
  'CREATE TABLE version_files(file_key TEXT PRIMARY KEY, issued INTEGER NOT NULL)',
  `CREATE TABLE versions(
    file_key TEXT NOT NULL, seq INTEGER NOT NULL, version_id TEXT NOT NULL, content_hash TEXT NOT NULL,
    size INTEGER NOT NULL, saved_at TEXT NOT NULL, revision TEXT NOT NULL, address TEXT NOT NULL,
    PRIMARY KEY(file_key, seq))`,
  'CREATE TABLE verification_reports(id INTEGER PRIMARY KEY AUTOINCREMENT, report TEXT NOT NULL)',
  'CREATE TABLE version_imports(name TEXT PRIMARY KEY, imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)',
];

const LEGACY_LEDGER = 'ledger.jsonl';
const LEGACY_VERIFICATION = 'verification.jsonl';
const IMPORTED_SUFFIX = '.imported';

type LoreEvent = readonly [tag: string, data: Record<string, unknown>];

interface LoreCall {
  callback(listener: (event: { tag: number; data?: unknown }) => void): { waitAsync(): Promise<unknown> };
}

const TAG_NAMES = new Map<number, string>(
  Object.entries(LoreEventTag as unknown as Record<string, number | string>)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
    .map(([name, value]) => [value, name]),
);

/** Lore が取り出しの途中で残すことがある一時のファイルの名前の末尾(S0-005) */
const TEMPORARY_SUFFIX = '.~loretemp';

/**
 * 読むだけの命令をやり直す回数と、最初の間隔(回を重ねるごとに 2 倍にする。合わせて約 2.5 秒)。
 *
 * Lore は、書き込みの命令の完了を通知した後も、店の索引の書き出しを裏で続ける。読むだけの命令はそれを待たないので、
 * 書き込みの直後の読み出しが、一過性に「Not found」「Address not found」で失敗する(S0-026。内容は壊れない。
 * 観測した 1,357 回の失敗は、すべて 2 回以内のやり直しで読めた)。
 * ただし、PC が混んでいると、間隔を合わせて 0.2 秒の 5 回では足りないことがあった(2026-12-30。全体のテストを並べて流したとき)。
 * 書き込みの後に repositoryFlush を呼んで重なりを無くし(flushAfterWrite)、それでも失敗した読み出しはやり直す。
 */
const READ_ATTEMPTS = 8;
const READ_RETRY_MS = 20;

function sha256(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

/** SDK のイベントの値(ハッシュなどは SDK の型)を、文字列と数値だけの値へ直す。SDK の型を境界の外へ出さないため */
function plain(data: unknown): Record<string, unknown> {
  if (data === null || typeof data !== 'object') return {};
  return JSON.parse(JSON.stringify(data, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value))) as Record<string, unknown>;
}

function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split('\n')[0] ?? '').slice(0, 200);
}

export class LoreVersionStore implements VersionStore {
  private readonly files = new Map<string, FileState>();
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly storagePath: string,
    private readonly repoPath: string,
    private readonly ledger: Ledger,
    private readonly clock: () => Date,
  ) {}

  static async open(storagePath: string, clock: () => Date): Promise<VersionStore> {
    const repoPath = path.join(storagePath, 'repo');
    let ledger: Ledger | undefined;
    try {
      fs.mkdirSync(path.join(repoPath, 'files'), { recursive: true });
      ledger = openLedger({ path: path.join(storagePath, 'filetto.db') });
      const store = new LoreVersionStore(storagePath, repoPath, ledger, clock);
      if (!fs.existsSync(path.join(repoPath, '.lore'))) {
        await store.call(lore.repositoryCreate(store.globals(), { repositoryUrl: 'filetto' }) as unknown as LoreCall);
      }
      ledger.migrate('version', SCHEMA);
      store.importLegacy();
      store.loadLedger();
      return store;
    } catch (error) {
      ledger?.close();
      throw new VersionStoreError('unavailable', `保管領域を開けません: ${reasonOf(error)}`);
    }
  }

  save(fileKey: string, content: Uint8Array): Promise<VersionRecord> {
    return this.enqueue(async () => {
      assertFileKey(fileKey);
      const state = this.stateOf(fileKey);
      const contentHash = sha256(content);
      const latest = state.versions.at(-1);
      // 直前のバージョンと同じ内容は、新しいバージョンにしない(内容が変わっていないため、保管するものが無い)
      if (latest !== undefined && latest.contentHash === contentHash) return toRecord(latest);

      const workingFile = this.workingFile(fileKey);
      let revision: string;
      let address: string;
      try {
        fs.writeFileSync(workingFile, content);
        await this.call(lore.fileStage(this.globals(), { paths: [workingFile] }) as unknown as LoreCall);
        const committed = await this.call(lore.revisionCommit(this.globals(), { message: `save ${fileKey}` }) as unknown as LoreCall);
        await this.flushAfterWrite();
        ({ revision, address } = await this.latestStored(workingFile, committedRevision(committed)));
      } catch (error) {
        throw new VersionStoreError('failed', `バージョンを保管できません: ${reasonOf(error)}`);
      }
      const entry: LedgerSave = {
        op: 'save',
        fileKey,
        versionId: `v${state.issued + 1}`,
        contentHash,
        size: content.byteLength,
        savedAt: this.clock().toISOString(),
        revision,
        address,
      };
      try {
        this.ledger.transaction(() => this.insertVersion(entry, state.issued + 1));
      } catch (error) {
        throw new VersionStoreError('failed', `バージョンを記録できません: ${reasonOf(error)}`);
      }
      state.issued += 1;
      state.versions.push(entry);
      return toRecord(entry);
    });
  }

  list(fileKey: string): Promise<readonly VersionRecord[]> {
    return this.enqueue(async () => {
      assertFileKey(fileKey);
      return (this.files.get(fileKey)?.versions ?? []).map(toRecord);
    });
  }

  read(fileKey: string, versionId: string): Promise<Uint8Array> {
    return this.enqueue(async () => {
      assertFileKey(fileKey);
      const entry = this.files.get(fileKey)?.versions.find((v) => v.versionId === versionId);
      if (entry === undefined) throw new VersionStoreError('not-found', 'バージョンがありません');
      return this.extract(entry);
    });
  }

  verify(): Promise<VerificationReport> {
    return this.enqueue(async () => {
      const startedAt = this.clock().toISOString();
      const corrupted: CorruptedVersion[] = [];
      let checked = 0;
      // Lore の検証(repositoryVerifyState)は内容の破損を検出しない(S0-023)。各バージョンを取り出して、保存時のハッシュと照合する
      for (const state of this.files.values()) {
        for (const entry of state.versions) {
          checked += 1;
          let content: Uint8Array;
          try {
            content = await this.extract(entry);
          } catch {
            corrupted.push({ fileKey: entry.fileKey, versionId: entry.versionId, reason: 'unreadable' });
            continue;
          }
          if (sha256(content) !== entry.contentHash) {
            corrupted.push({ fileKey: entry.fileKey, versionId: entry.versionId, reason: 'hash-mismatch' });
          }
        }
      }
      const report: VerificationReport = { startedAt, checked, corrupted, removedTemporary: this.removeTemporary() };
      try {
        this.ledger.run('INSERT INTO verification_reports(report) VALUES(?)', JSON.stringify(report));
      } catch (error) {
        throw new VersionStoreError('failed', `検証の結果を記録できません: ${reasonOf(error)}`);
      }
      return report;
    });
  }

  verificationLog(): Promise<readonly VerificationReport[]> {
    return this.enqueue(async () => {
      try {
        return this.ledger
          .all<{ report: string }>('SELECT report FROM verification_reports ORDER BY id')
          .map((row) => JSON.parse(row.report) as VerificationReport);
      } catch (error) {
        throw new VersionStoreError('failed', `検証の記録を読めません: ${reasonOf(error)}`);
      }
    });
  }

  deleteAll(fileKey: string): Promise<number> {
    return this.enqueue(async () => {
      assertFileKey(fileKey);
      const state = this.files.get(fileKey);
      if (state === undefined || state.versions.length === 0) return 0;
      const count = state.versions.length;
      const workingFile = this.workingFile(fileKey);
      try {
        // 版ごとの内容を、所在を指定して消す(S0-023 の追記。パスの指定は最新の版の内容しか消さない)
        for (const address of new Set(state.versions.map((v) => v.address))) {
          await this.call(lore.fileObliterate(this.globals(), { address }) as unknown as LoreCall);
        }
        // 作業用のファイルも消し、消したことをコミットする(同じ fileKey を後でまた保管できるようにする)
        if (fs.existsSync(workingFile)) {
          fs.rmSync(workingFile, { force: true });
          await this.call(lore.fileStage(this.globals(), { paths: [workingFile] }) as unknown as LoreCall);
          await this.call(lore.revisionCommit(this.globals(), { message: `delete ${fileKey}` }) as unknown as LoreCall);
        }
        await this.flushAfterWrite();
      } catch (error) {
        throw new VersionStoreError('failed', `バージョンを消せません: ${reasonOf(error)}`);
      }
      try {
        // 版の行を台帳から実際に消す。振った番号(version_files.issued)は残し、同じ fileKey の次の版は続きの番号になる
        this.ledger.run('DELETE FROM versions WHERE file_key = ?', fileKey);
      } catch (error) {
        throw new VersionStoreError('failed', `バージョンの記録を消せません: ${reasonOf(error)}`);
      }
      state.versions = [];
      return count;
    });
  }

  close(): Promise<void> {
    const done = this.queue.then(
      () => undefined,
      () => undefined,
    );
    this.closed = true;
    return done.then(() => this.ledger.close());
  }

  /** バージョンの内容を取り出す。取り出せなければ VersionStoreError(failed) */
  private async extract(entry: LedgerSave): Promise<Uint8Array> {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-version-'));
    try {
      const output = path.join(outDir, 'content');
      await this.retryRead(() =>
        this.call(
          lore.fileWrite(this.globals(), { path: this.workingFile(entry.fileKey), revision: entry.revision, output }) as unknown as LoreCall,
        ),
      );
      return new Uint8Array(fs.readFileSync(output));
    } catch (error) {
      throw new VersionStoreError('failed', `バージョンを取り出せません: ${reasonOf(error)}`);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  /** 名前が `.~loretemp` で終わるファイルとディレクトリを、保管パスの下から消す(F-001 基準21)。消したものの相対パスを返す */
  private removeTemporary(): string[] {
    const removed: string[] = [];
    const walk = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.name.endsWith(TEMPORARY_SUFFIX)) {
          try {
            fs.rmSync(full, { recursive: true, force: true });
            removed.push(path.relative(this.storagePath, full).split(path.sep).join('/'));
          } catch {
            // 消せなかったものは、次の検証でまた試みる
          }
        } else if (entry.isDirectory()) {
          walk(full);
        }
      }
    };
    walk(this.storagePath);
    return removed.sort();
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new VersionStoreError('unavailable', '保管領域は閉じています'));
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private globals(): { repositoryPath: string; offline: true } {
    return { repositoryPath: this.repoPath, offline: true };
  }

  private workingFile(fileKey: string): string {
    // fileKey をそのままファイル名にしない。大文字と小文字を区別しないファイルシステムで、別の fileKey が同じファイルになるため
    return path.join(this.repoPath, 'files', createHash('sha256').update(fileKey).digest('hex'));
  }

  private stateOf(fileKey: string): FileState {
    let state = this.files.get(fileKey);
    if (state === undefined) {
      state = { versions: [], issued: 0 };
      this.files.set(fileKey, state);
    }
    return state;
  }

  private async call(invocation: LoreCall): Promise<LoreEvent[]> {
    const events: LoreEvent[] = [];
    await invocation
      .callback((event) => {
        events.push([TAG_NAMES.get(event.tag) ?? String(event.tag), plain(event.data)]);
      })
      .waitAsync();
    return events;
  }

  /**
   * いま保管したリビジョンの番号と、その内容の所在(<hash>-<context>)。
   * committed(コミットのイベントが知らせたリビジョンの番号)が分かるときは、履歴の先頭がその番号であることを確かめ、
   * 違えば古い履歴とみなしてやり直す(誤ったリビジョンを台帳へ書かない)。
   */
  private latestStored(workingFile: string, committed: number | undefined): Promise<{ revision: string; address: string }> {
    return this.retryRead(async () => {
      const stored = await this.readLatest(workingFile);
      if (committed !== undefined && Number(stored.revision) !== committed) {
        throw new Error('保管したリビジョンが履歴の先頭にありません');
      }
      return stored;
    });
  }

  /** 書き込みの命令の後に呼ぶ。店の書き出しを済ませ、直後の読み出しと重ならないようにする(S0-026)。失敗しても保管は済んでいるので、やり直しに任せる */
  private async flushAfterWrite(): Promise<void> {
    try {
      await this.call(lore.repositoryFlush(this.globals(), {}) as unknown as LoreCall);
    } catch {
      // 書き出しを待てなくても、保管された内容は失われない。直後の読み出しはやり直しで受ける
    }
  }

  /** 読むだけの命令を、間を置いてやり直す */
  private async retryRead<T>(read: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS * 2 ** (attempt - 1)));
      try {
        return await read();
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  private async readLatest(workingFile: string): Promise<{ revision: string; address: string }> {
    const events = await this.call(lore.fileHistory(this.globals(), { path: workingFile, length: 1 }) as unknown as LoreCall);
    const latest = events
      .filter(([tag]) => tag === 'FILE_HISTORY')
      .map(([, data]) => data)
      .sort((a, b) => Number(b['revisionNumber']) - Number(a['revisionNumber']))[0];
    const number = Number(latest?.['revisionNumber']);
    const address = latest?.['address'] as { hash?: unknown; context?: unknown } | undefined;
    if (!Number.isFinite(number) || typeof address?.hash !== 'string' || typeof address.context !== 'string') {
      throw new Error('保管したリビジョンを読めません');
    }
    return { revision: String(number), address: `${address.hash}-${address.context}` };
  }

  /** 台帳から、ファイルごとの保管済みのバージョンと、振った番号の数を読む */
  private loadLedger(): void {
    for (const row of this.ledger.all<{ file_key: string; issued: number }>('SELECT file_key, issued FROM version_files ORDER BY rowid')) {
      this.stateOf(row.file_key).issued = row.issued;
    }
    for (const row of this.ledger.all<VersionRow>(
      'SELECT file_key, version_id, content_hash, size, saved_at, revision, address FROM versions ORDER BY file_key, seq',
    )) {
      this.stateOf(row.file_key).versions.push({
        op: 'save',
        fileKey: row.file_key,
        versionId: row.version_id,
        contentHash: row.content_hash,
        size: row.size,
        savedAt: row.saved_at,
        revision: row.revision,
        address: row.address,
      });
    }
  }

  /** バージョンを 1 件、台帳へ足す。seq は、その fileKey に振った番号(消した後も戻さない)。トランザクションの中で呼ぶ */
  private insertVersion(entry: LedgerSave, seq: number): void {
    this.ledger.run(
      'INSERT INTO version_files(file_key, issued) VALUES(?, ?) ON CONFLICT(file_key) DO UPDATE SET issued = excluded.issued',
      entry.fileKey,
      seq,
    );
    this.ledger.run(
      'INSERT INTO versions(file_key, seq, version_id, content_hash, size, saved_at, revision, address) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      entry.fileKey,
      seq,
      entry.versionId,
      entry.contentHash,
      entry.size,
      entry.savedAt,
      entry.revision,
      entry.address,
    );
  }

  /**
   * 以前の形式(JSONL)を台帳へ取り込む(ADR-0006 決定4)。取り込みは 1 つのトランザクションで、読めない行があれば何も取り込まない。
   * 確定した後で、元のファイルの名前の末尾へ `.imported` を付ける。取り込み済みの名前は台帳が覚え、二重には取り込まない。
   */
  private importLegacy(): void {
    const pending = [LEGACY_LEDGER, LEGACY_VERIFICATION].filter(
      (name) =>
        fs.existsSync(path.join(this.storagePath, name)) &&
        this.ledger.get('SELECT name FROM version_imports WHERE name = ?', name) === undefined,
    );
    if (pending.length === 0) return;
    const linesOf = (name: string): string[] =>
      fs
        .readFileSync(path.join(this.storagePath, name), 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '');
    this.ledger.transaction(() => {
      if (pending.includes(LEGACY_LEDGER)) {
        const issued = new Map<string, number>();
        for (const line of linesOf(LEGACY_LEDGER)) {
          const entry = JSON.parse(line) as LedgerEntry;
          if (entry.op === 'save') {
            const seq = (issued.get(entry.fileKey) ?? 0) + 1;
            issued.set(entry.fileKey, seq);
            this.insertVersion(entry, seq);
          } else {
            this.ledger.run('DELETE FROM versions WHERE file_key = ?', entry.fileKey);
          }
        }
      }
      if (pending.includes(LEGACY_VERIFICATION)) {
        for (const line of linesOf(LEGACY_VERIFICATION)) {
          this.ledger.run('INSERT INTO verification_reports(report) VALUES(?)', JSON.stringify(JSON.parse(line)));
        }
      }
      for (const name of pending) {
        this.ledger.run('INSERT INTO version_imports(name) VALUES(?)', name);
      }
    });
    for (const name of pending) {
      fs.renameSync(path.join(this.storagePath, name), path.join(this.storagePath, name + IMPORTED_SUFFIX));
    }
  }
}

/** コミットのイベントが知らせたリビジョンの番号。読めなければ undefined */
function committedRevision(events: readonly LoreEvent[]): number | undefined {
  for (const [tag, data] of events) {
    if (tag !== 'REVISION_COMMIT_REVISION') continue;
    const value = Number(data['revisionNumber']);
    if (Number.isFinite(value)) return value;
  }
  return undefined;
}

function toRecord(entry: LedgerSave): VersionRecord {
  return {
    versionId: entry.versionId,
    fileKey: entry.fileKey,
    contentHash: entry.contentHash,
    size: entry.size,
    savedAt: entry.savedAt,
  };
}
