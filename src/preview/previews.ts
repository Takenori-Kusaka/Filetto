import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run } from './run.js';

/**
 * Office 文書の PDF への変換と、縮小表示(F-006 基準 19〜22、ADR-0012 決定2)。
 * 中身を信用できない文書を読むので、どちらも別のプロセスで、時間を限って動かす。原本は渡さず、一時的な写しを渡す。
 */

export type PreviewErrorReason = 'unsupported' | 'unavailable' | 'failed' | 'timeout';

export class PreviewError extends Error {
  readonly reason: PreviewErrorReason;

  constructor(reason: PreviewErrorReason, message: string) {
    super(message);
    this.name = 'PreviewError';
    this.reason = reason;
  }
}

export interface PreviewInput {
  readonly name: string;
  /** 内容の SHA-256。結果を残すときの名前になる */
  readonly contentHash: string;
  open(): Promise<Readable>;
}

export interface Previews {
  /** Office 文書を変換した PDF。ほかの種類は unsupported */
  pdf(input: PreviewInput): Promise<Uint8Array>;
  /** 1 ページ目または画像全体を縮めた PNG */
  thumbnail(input: PreviewInput): Promise<Uint8Array>;
}

const OFFICE: ReadonlySet<string> = new Set(['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx']);
const IMAGES: ReadonlySet<string> = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp']);
const DEFAULT_TIMEOUT_MS = 60_000;
/** 残した結果を消すまでの時間。元の文書を消した後に、写しが残り続けないようにする */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** マクロを動かさず、文書の中のリンクの先を取りに行かせない */
const setting = (group: string, name: string): string =>
  `<item oor:path="/org.openoffice.Office.Common/${group}"><prop oor:name="${name}" oor:op="fuse"><value>true</value></prop></item>`;
const PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
${setting('Security/Scripting', 'DisableMacrosExecution')}
${setting('Security/Scripting', 'DisableActiveContent')}
${setting('Security/Scripting', 'BlockUntrustedRefererLinks')}
</oor:items>
`;

/** ビルドした JS が在ればそれを、無ければ(ソースのまま動かすとき)TypeScript を起こす */
function workerPath(): string {
  const built = fileURLToPath(new URL('./thumbnail-worker.js', import.meta.url));
  return fs.existsSync(built) ? built : fileURLToPath(new URL('./thumbnail-worker.ts', import.meta.url));
}

/** 1 つずつ順に動かす */
function inTurn(): <T>(work: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const next = last.then(work);
    last = next.catch(() => undefined);
    return next;
  };
}

export function openPreviews(options: {
  /** 結果の置き場。派生物なので、消しても作り直せる */
  directory: string;
  /** LibreOffice の命令。渡さないと、Office 文書は unavailable */
  office?: { command: string; args?: readonly string[] };
  timeoutMs?: number;
}): Previews {
  const { directory, office, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const work = path.join(directory, '.work');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name);
    const stats = fs.statSync(file);
    if (stats.isFile() && stats.mtimeMs < Date.now() - KEEP_MS) fs.rmSync(file, { force: true });
  }

  const converting = inTurn();
  // shortcut: 縮小表示も 1 件ずつ, 一覧の表示が待たされるようなら同時の数を増やす
  const drawing = inTurn();
  const making = new Map<string, Promise<Uint8Array>>();

  /** 残した結果が在ればそれを返す。無ければ、作業用のフォルダを渡して作り、残す。同じものへの同時の要求は 1 回にまとめる */
  const kept = (contentHash: string, extension: 'pdf' | 'png', make: (folder: string) => Promise<string>): Promise<Uint8Array> => {
    if (!/^[\w-]+$/.test(contentHash)) return Promise.reject(new PreviewError('failed', '内容のハッシュの形が違います'));
    const file = path.join(directory, `${contentHash}.${extension}`);
    const running = making.get(file);
    if (running !== undefined) return running;
    const started = (async () => {
      try {
        return new Uint8Array(await fsp.readFile(file));
      } catch {
        // まだ作っていない
      }
      const folder = path.join(work, randomUUID());
      await fsp.mkdir(folder);
      try {
        const made = await make(folder);
        const bytes = new Uint8Array(await fsp.readFile(made));
        await fsp.rename(made, file);
        return bytes;
      } catch (error) {
        throw error instanceof PreviewError ? error : new PreviewError('failed', '表示用の内容を作れません');
      } finally {
        await fsp.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
      }
    })().finally(() => making.delete(file));
    making.set(file, started);
    return started;
  };

  const finished = (outcome: Awaited<ReturnType<typeof run>>): void => {
    if (outcome === 'timeout') throw new PreviewError('timeout', '上限の時間を超えたため、処理を終わらせました');
    if (outcome === 'failed') throw new PreviewError('failed', '表示用の内容を作れません');
  };

  const pdf = async (input: PreviewInput): Promise<Uint8Array> => {
    const extension = path.extname(input.name).toLowerCase();
    if (!OFFICE.has(extension)) throw new PreviewError('unsupported', 'Office 文書ではありません');
    // 前に変換した結果が残っていれば、LibreOffice が無くなった後も返せる
    return kept(input.contentHash, 'pdf', (folder) =>
      converting(async () => {
        if (office === undefined) throw new PreviewError('unavailable', 'LibreOffice を使えません');
        const copy = path.join(folder, `document${extension}`);
        const profile = path.join(folder, 'profile');
        await fsp.mkdir(path.join(profile, 'user'), { recursive: true });
        await fsp.writeFile(path.join(profile, 'user', 'registrymodifications.xcu'), PROFILE);
        await pipeline(await input.open(), fs.createWriteStream(copy));
        const args = [...(office.args ?? []), `-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', folder, copy];
        finished(await run(office.command, args, timeoutMs));
        return path.join(folder, 'document.pdf');
      }),
    );
  };

  return Object.freeze({
    pdf,
    async thumbnail(input: PreviewInput): Promise<Uint8Array> {
      const extension = path.extname(input.name).toLowerCase();
      const isOffice = OFFICE.has(extension);
      if (!isOffice && extension !== '.pdf' && !IMAGES.has(extension)) throw new PreviewError('unsupported', '縮小表示を作れない種類です');
      return kept(input.contentHash, 'png', async (folder) => {
        const copy = path.join(folder, 'source');
        const made = path.join(folder, 'thumbnail.png');
        if (isOffice) await fsp.writeFile(copy, await pdf(input));
        else await pipeline(await input.open(), fs.createWriteStream(copy));
        finished(await drawing(() => run(process.execPath, [workerPath(), IMAGES.has(extension) ? 'image' : 'pdf', copy, made], timeoutMs)));
        return made;
      });
    },
  });
}
