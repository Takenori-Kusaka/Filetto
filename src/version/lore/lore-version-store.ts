import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lore } from '@lore-vcs/sdk';
import { LoreEventTag } from '@lore-vcs/sdk/types/enums';
import { assertFileKey, VersionStoreError } from '../version-store.js';
import type { CorruptedVersion, VerificationReport, VersionRecord, VersionStore } from '../version-store.js';

/**
 * Lore(JavaScript の SDK、オフライン)による VersionStore の実装(ADR-0004 決定3)。
 *
 * 置き方:
 *   <storagePath>/repo/           Lore のリポジトリ。files/<fileKey> に、ファイルごとの最新の内容を写してコミットする
 *   <storagePath>/ledger.jsonl    Filetto の台帳(追記だけ)。バージョンの一覧・内容のハッシュ・Lore の中の所在を持つ
 *   <storagePath>/verification.jsonl  保管領域の検証の記録(追記だけ)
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

/** コミットの直後の履歴の読み出しをやり直す回数と、間隔の単位(回を重ねるごとに延ばす) */
const HISTORY_ATTEMPTS = 5;
const HISTORY_RETRY_MS = 20;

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
    private readonly ledgerPath: string,
    private readonly clock: () => Date,
  ) {}

  static async open(storagePath: string, clock: () => Date): Promise<VersionStore> {
    const repoPath = path.join(storagePath, 'repo');
    const store = new LoreVersionStore(storagePath, repoPath, path.join(storagePath, 'ledger.jsonl'), clock);
    try {
      fs.mkdirSync(path.join(repoPath, 'files'), { recursive: true });
      if (!fs.existsSync(path.join(repoPath, '.lore'))) {
        await store.call(lore.repositoryCreate(store.globals(), { repositoryUrl: 'filetto' }) as unknown as LoreCall);
      }
      store.loadLedger();
    } catch (error) {
      throw new VersionStoreError('unavailable', `保管領域を開けません: ${reasonOf(error)}`);
    }
    return store;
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
        await this.call(lore.revisionCommit(this.globals(), { message: `save ${fileKey}` }) as unknown as LoreCall);
        ({ revision, address } = await this.latestStored(workingFile));
      } catch (error) {
        throw new VersionStoreError('failed', `バージョンを保管できません: ${reasonOf(error)}`);
      }
      state.issued += 1;
      const entry: LedgerSave = {
        op: 'save',
        fileKey,
        versionId: `v${state.issued}`,
        contentHash,
        size: content.byteLength,
        savedAt: this.clock().toISOString(),
        revision,
        address,
      };
      this.append(entry);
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
      fs.appendFileSync(this.verificationPath(), `${JSON.stringify(report)}\n`);
      return report;
    });
  }

  verificationLog(): Promise<readonly VerificationReport[]> {
    return this.enqueue(async () => {
      if (!fs.existsSync(this.verificationPath())) return [];
      return fs
        .readFileSync(this.verificationPath(), 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as VerificationReport);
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
      } catch (error) {
        throw new VersionStoreError('failed', `バージョンを消せません: ${reasonOf(error)}`);
      }
      this.append({ op: 'delete', fileKey, deletedAt: this.clock().toISOString() });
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
    return done;
  }

  /** バージョンの内容を取り出す。取り出せなければ VersionStoreError(failed) */
  private async extract(entry: LedgerSave): Promise<Uint8Array> {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-version-'));
    try {
      const output = path.join(outDir, 'content');
      await this.call(
        lore.fileWrite(this.globals(), { path: this.workingFile(entry.fileKey), revision: entry.revision, output }) as unknown as LoreCall,
      );
      return new Uint8Array(fs.readFileSync(output));
    } catch (error) {
      throw new VersionStoreError('failed', `バージョンを取り出せません: ${reasonOf(error)}`);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  private verificationPath(): string {
    return path.join(this.storagePath, 'verification.jsonl');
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
   *
   * コミットの直後の履歴の読み出しは、まれに「Not found」「Address not found」で失敗する(1 MiB の内容で 1260 回中 3 回。
   * 20 ms 後のやり直しで、観測した 2 回とも読めた。原因は分かっていない)。読むだけの操作なので、間を置いてやり直す。
   */
  private async latestStored(workingFile: string): Promise<{ revision: string; address: string }> {
    let lastError: unknown;
    for (let attempt = 0; attempt < HISTORY_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, HISTORY_RETRY_MS * attempt));
      try {
        return await this.readLatest(workingFile);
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

  private loadLedger(): void {
    if (!fs.existsSync(this.ledgerPath)) return;
    for (const line of fs.readFileSync(this.ledgerPath, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      const entry = JSON.parse(line) as LedgerEntry;
      const state = this.stateOf(entry.fileKey);
      if (entry.op === 'save') {
        state.versions.push(entry);
        state.issued += 1;
      } else {
        state.versions = [];
      }
    }
  }

  private append(entry: LedgerEntry): void {
    fs.appendFileSync(this.ledgerPath, `${JSON.stringify(entry)}\n`);
  }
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
