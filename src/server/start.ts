import fs from 'node:fs';
import type { Server } from 'node:http';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApp } from '../api/index.js';
import type { AccessControl, AppDeps } from '../api/index.js';
import { createTokenVerifier, openAccessAudit, scopeOf, scopeParts } from '../auth/index.js';
import type { AccessAudit, GuardedParts } from '../auth/index.js';
import { AuthConfigError, ENV_AUTH, loadAuthConfig } from '../config/auth.js';
import { ConfigError, ENV_LORE_PATH, loadConfig } from '../config/index.js';
import { ChunkConfigError, loadChunkConfig } from '../config/chunk.js';
import { ENV_DERIVED_PATH, loadDerivedConfig } from '../config/derived.js';
import { loadPreviewConfig } from '../config/preview.js';
import { openPreviews } from '../preview/index.js';
import { ExtractConfigError, loadExtractConfig } from '../config/extract.js';
import { loadModelConfig, loadSearchWeights, SearchConfigError } from '../config/model.js';
import { loadRetentionConfig, RetentionConfigError } from '../config/retention.js';
import { DocumentsConfigError, loadDocumentsConfig } from '../config/search.js';
import { loadNoteMessages, NoteMessagesError } from '../config/note-messages.js';
import { loadScanConfig, ScanConfigError } from '../config/scan.js';
import { ENV_SOURCE_PATH, loadServerConfig } from '../config/server.js';
import { loadUploadConfig } from '../config/upload.js';
import { ENV_TRASH_PATH, loadTrashConfig } from '../config/trash.js';
import { loadUiConfig, UiConfigError } from '../config/ui.js';
import { loadVerificationConfig } from '../config/verification.js';
import { openDocuments, recordUses } from '../documents/index.js';
import type { Documents } from '../documents/index.js';
import { openFileCreator, openFileKeys, openFileMover } from '../files/index.js';
import { openDocumentUses, openHistory } from '../history/index.js';
import { announceArrivals, followOperations, startIngestion } from '../ingest/index.js';
import type { Ingestion, IngestionParts } from '../ingest/index.js';
import { openLedger } from '../ledger/index.js';
import type { Ledger } from '../ledger/index.js';
import { createMcpHttpHandler, createMcpServer } from '../mcp/index.js';
import type { McpDeps } from '../mcp/index.js';
import { openSourceRoot } from '../storage/index.js';
import { openTrash, openTrashedContents, startRetentionSweep } from '../trash/index.js';
import { openVersionReadLog, openVersionStore, startPeriodicVerification } from '../version/index.js';
import type { VersionStore } from '../version/index.js';

/**
 * 起動の入口(F-001 Task-15)。設定を読み、部品を開いてつなぎ、待ち受けを始める。
 *
 * - 設定が足りない・解釈できないときは、何も開かずに標準エラー出力へ記録して中止する(基準 19 と、保持期間の値の基準)
 * - バージョンの保管や台帳を開けなくても、閲覧の経路は待ち受ける(基準 22)。開けなかったものに依る経路は 503 を返す
 * - 保持期間の巡回と、保管領域の定期検証を始める(基準 7・20)
 */

interface Timers {
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface StartOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** '--mcp-stdio' を含むと、HTTP を開かずに MCP を標準入出力で話す */
  readonly argv?: readonly string[];
  readonly stderr: { write(text: string): unknown };
  /** false なら、ポートを開かない(試験用)。既定は true */
  readonly listen?: boolean;
  /** --mcp-stdio のときの入出力。既定は process の標準入出力 */
  readonly stdio?: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream };
  readonly clock?: () => Date;
  readonly timers?: Timers;
  /** 既定値のファイル。既定は同梱の config/defaults.json */
  readonly defaultsPath?: string;
  /** ディレクトリが載るボリュームの識別。既定は、在る祖先までたどった fs.statSync(…).dev */
  readonly volumeOf?: (directory: string) => unknown;
  /** false なら、文書の取り込みを始めない(試験用)。既定は始める */
  readonly ingestion?: false | { readonly parts?: IngestionParts; readonly scanIntervalMs?: number; readonly leaseMs?: number; readonly leaseIntervalMs?: number };
}

export interface Running {
  readonly mode: 'http' | 'mcp-stdio';
  /** 実際に待ち受けているアドレス。待ち受けていないときは undefined */
  readonly address?: { readonly host: string; readonly port: number };
  /** 開けなかったもの。空なら全部そろっている */
  readonly degraded: readonly ('ledger' | 'versions' | 'derived')[];
  /** 文書の取り込みと検索。始めていないときは無い */
  readonly ingestion?: Ingestion;
  /** ポートを開かずに、同じアプリへ要求を渡す */
  handle(request: Request): Promise<Response>;
  /** 巡回と検証を止め、待ち受けを閉じ、保管領域と台帳を閉じる */
  close(): Promise<void>;
}

export type StartResult = { readonly ok: true; readonly running: Running } | { readonly ok: false; readonly exitCode: number };

/** 設定の誤りで起動を中止するときの終了コード(sysexits の EX_CONFIG) */
const EXIT_CONFIG = 78;
/** 設定の誤り。1 つでも在れば、何も開かずに起動を中止する */
const CONFIG_ERRORS = [ConfigError, RetentionConfigError, UiConfigError, ChunkConfigError, ExtractConfigError, ScanConfigError, SearchConfigError, DocumentsConfigError, NoteMessagesError, AuthConfigError];
/** 同梱の画面をまとめた出力の、既定の場所(npm run build:web が作る) */
const DEFAULT_UI_DIR = path.resolve(import.meta.dirname, '../../web/dist');
const MCP_STDIO_FLAG = '--mcp-stdio';

/** 値の無い項目を除く */
function present<T extends object>(values: T): { [K in keyof T]?: NonNullable<T[K]> } {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as { [K in keyof T]?: NonNullable<T[K]> };
}

function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split('\n')[0] ?? '').slice(0, 200);
}

/** まだ無いディレクトリは、在る祖先のボリュームで見る */
function defaultVolumeOf(directory: string): unknown {
  let current = path.resolve(directory);
  for (;;) {
    try {
      return fs.statSync(current).dev;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

export async function start(options: StartOptions): Promise<StartResult> {
  const { env, stderr } = options;
  const mcpStdio = (options.argv ?? []).includes(MCP_STDIO_FLAG);
  const abort = (messages: readonly string[]): StartResult => {
    for (const message of messages) stderr.write(`filetto: 起動を中止します。${message}\n`);
    return { ok: false, exitCode: EXIT_CONFIG };
  };

  // --- 設定をすべて先に読む。1 つでも誤りがあれば、何も開かない
  const problems: string[] = [];
  const attempt = <T>(load: () => T): T | undefined => {
    try {
      return load();
    } catch (error) {
      if (CONFIG_ERRORS.some((kind) => error instanceof kind)) {
        problems.push((error as Error).message);
        return undefined;
      }
      throw error;
    }
  };
  const lore = attempt(() => loadConfig(env));
  const server = attempt(() => loadServerConfig(env));
  const rawSource = env[ENV_SOURCE_PATH];
  // 原本のパスが無いときも、ゴミ箱と派生物のパスの不足は同じ起動で知らせる
  const sourcePath = rawSource === undefined || rawSource === '' ? path.resolve('.') : rawSource;
  const trashConfig = attempt(() => loadTrashConfig(env, { sourcePath }));
  const derivedConfig = attempt(() => loadDerivedConfig(env, { sourcePath }));
  const defaults = options.defaultsPath === undefined ? {} : { defaultsPath: options.defaultsPath };
  const retentionConfig = attempt(() => loadRetentionConfig(env, defaults));
  // 同梱の画面。未設定なら、まとめた出力(web/dist)が在るときだけ配る
  const uiConfig = attempt(() => loadUiConfig(env, { defaultDir: DEFAULT_UI_DIR }));
  const verification = attempt(() => loadVerificationConfig(env, defaults));
  const extractConfig = attempt(() => loadExtractConfig(env, defaults));
  const chunkConfig = attempt(() => loadChunkConfig(env, defaults));
  const weights = attempt(() => loadSearchWeights(env, defaults));
  const scanConfig = attempt(() => loadScanConfig(env, defaults));
  const messages = attempt(() => loadNoteMessages(env));
  const documentsConfig = attempt(() => loadDocumentsConfig(env, defaults));
  const previewConfig = attempt(() => loadPreviewConfig(env));
  const uploadConfig = attempt(() => loadUploadConfig(env));
  const auth = attempt(() => loadAuthConfig(env));
  if (auth !== undefined && mcpStdio) {
    problems.push(`認可を適用する設定(環境変数 ${ENV_AUTH}=on)では、標準入出力の MCP(${MCP_STDIO_FLAG})を使えません。JWT を渡す所が無いためです`);
  }
  if (
    problems.length > 0 ||
    documentsConfig === undefined ||
    messages === undefined ||
    lore === undefined ||
    server === undefined ||
    trashConfig === undefined ||
    retentionConfig === undefined ||
    verification === undefined ||
    derivedConfig === undefined ||
    extractConfig === undefined ||
    chunkConfig === undefined ||
    weights === undefined ||
    scanConfig === undefined ||
    previewConfig === undefined ||
    uploadConfig === undefined
  ) {
    return abort(problems);
  }

  // ゴミ箱への移動は rename で行う(実体を複製しない)。別のボリュームでは必ず失敗するので、始めない
  const volumeOf = options.volumeOf ?? defaultVolumeOf;
  if (volumeOf(server.sourcePath) !== volumeOf(trashConfig.trashPath)) {
    return abort([`環境変数 ${ENV_TRASH_PATH} のゴミ箱は、原本ディレクトリ(${ENV_SOURCE_PATH})と同じボリュームに置いてください`]);
  }

  let source;
  try {
    source = await openSourceRoot(server.sourcePath, { followLinks: auth === undefined });
  } catch (error) {
    return abort([`環境変数 ${ENV_SOURCE_PATH} の原本ディレクトリを開けません: ${reasonOf(error)}`]);
  }

  const clock = options.clock ?? (() => new Date());
  const timers = options.timers;
  const degraded: ('ledger' | 'versions' | 'derived')[] = [];
  const closers: (() => void | Promise<void>)[] = [];

  // --- 台帳。開けなければ、台帳に依る経路(削除・復元・移動・履歴)を出さない
  let ledger: Ledger | undefined;
  try {
    fs.mkdirSync(lore.loreStoragePath, { recursive: true });
    ledger = openLedger({ path: path.join(lore.loreStoragePath, 'filetto.db') });
  } catch (error) {
    degraded.push('ledger');
    stderr.write(`filetto: 台帳を開けません。閲覧の経路だけで待ち受けます(${ENV_LORE_PATH}): ${reasonOf(error)}\n`);
  }

  // --- バージョンの保管。開けなければ、バージョンの経路だけ 503 にする(基準 22)
  let versions: VersionStore | undefined;
  try {
    versions = await openVersionStore({ storagePath: lore.loreStoragePath, clock });
  } catch (error) {
    degraded.push('versions');
    stderr.write(`filetto: バージョンの保管を開けません。バージョンの経路は 503 を返します(${ENV_LORE_PATH}): ${reasonOf(error)}\n`);
  }

  const appDeps: { -readonly [K in keyof AppDeps]: AppDeps[K] } = {
    source,
    allowedOrigins: server.allowedOrigins,
    allowedHosts: server.allowedHosts,
    basePath: server.basePath,
    retention: retentionConfig.retention,
    clock,
  };
  const mcpDeps: { -readonly [K in keyof McpDeps]: McpDeps[K] } = { retention: retentionConfig.retention, clock };
  if (versions !== undefined) appDeps.versions = versions;

  let ingestion: Ingestion | undefined;
  /** 文書の検索と取得。範囲を絞った部品からも、同じ作り方をする */
  let documentsOf: (parts: GuardedParts, via: 'rest' | 'mcp') => Documents | undefined = () => undefined;
  /** 取り込みへ渡す、台帳に依る部品 */
  let ledgerParts: Pick<Parameters<typeof startIngestion>[0], 'fileKeys' | 'trashed'> = {};

  if (ledger !== undefined) {
    const openedLedger = ledger;
    try {
      const history = openHistory({ ledger: openedLedger, clock });
      const fileKeys = openFileKeys(openedLedger);
      const followed = followOperations({
        trash: await openTrash({ source, trashPath: trashConfig.trashPath, ledger: openedLedger, clock, fileKeys, history }),
        mover: openFileMover({ source, history, fileKeys }),
        entries: () => ingestion?.entries(),
      });
      // 置き場はゴミ箱の中に作る。原本ディレクトリの外で、同じボリュームに在ることを確かめた場所のため
      const { creator, mover, trash } = announceArrivals({
        source,
        creator: openFileCreator({ source, history, fileKeys, stagingPath: path.join(trashConfig.trashPath, '.incoming'), ...uploadConfig }),
        ...followed,
        entries: () => ingestion?.entries(),
        onError: (error) => void stderr.write(`filetto: 置いたファイルを一覧へ入れられません(次の走査が拾います): ${reasonOf(error)}\n`),
      });
      Object.assign(appDeps, { history, fileKeys, trash, mover, creator, versionReadLog: openVersionReadLog({ ledger: openedLedger, clock }) });
      Object.assign(mcpDeps, { trash, mover });
      ledgerParts = { fileKeys, trashed: openTrashedContents({ trashPath: trashConfig.trashPath, ledger: openedLedger }) };
    } catch (error) {
      openedLedger.close();
      await versions?.close();
      return abort([`ゴミ箱を開けません(${ENV_TRASH_PATH}): ${reasonOf(error)}`]);
    }

    // 保持期間の巡回(基準 7)。バージョンの保管を開けていない間は、バージョンを持つ項目を消さずに残す
    const sweepVersions =
      versions ??
      ({
        deleteAll: () => Promise.reject(new Error('バージョンの保管を開けていません')),
      } as unknown as VersionStore);
    const sweep = startRetentionSweep({
      trashPath: trashConfig.trashPath,
      ledger: openedLedger,
      versions: sweepVersions,
      retention: retentionConfig.retention,
      intervalMs: retentionConfig.sweepIntervalMs,
      clock,
      ...(timers === undefined ? {} : { timers }),
      onReport: (report) => {
        for (const item of report.purged) {
          stderr.write(`filetto: 保持期間を過ぎた項目を消しました: ${item.originalPath}(バージョン ${item.versions} 件)\n`);
        }
        for (const item of report.failed) stderr.write(`filetto: 保持期間を過ぎた項目を消せませんでした(次の巡回でやり直します): ${item.id}\n`);
        // 消した項目の抽出テキストと索引も残さない(F-002 基準35)
        if (report.purged.length > 0) ingestion?.clean().catch((error: unknown) => stderr.write(`filetto: 派生物の後始末に失敗しました(次の走査でやり直します): ${reasonOf(error)}\n`));
      },
    });
    closers.push(() => sweep.stop());
  }

  if (versions !== undefined) {
    // 保管領域の定期検証(基準 20)。壊れたバージョンの識別子を記録に残し、標準エラー出力にも出す
    const verify = startPeriodicVerification(versions, {
      intervalMs: verification.verifyIntervalMs,
      ...(timers === undefined ? {} : { timers }),
      onReport: (report) => {
        for (const item of report.corrupted) stderr.write(`filetto: 保管済みのバージョンが壊れています: ${item.fileKey} ${item.versionId}(${item.reason})\n`);
      },
    });
    closers.push(() => verify.stop());
  }

  // --- 文書の取り込み(F-002)。待ち受けているサーバーと標準入出力の MCP が同時に動くときは、どちらか 1 つだけが取り込む(F-003 基準47)
  if (options.ingestion !== false) {
    try {
      const started = await startIngestion({
        source,
        derivedPath: derivedConfig.derivedPath,
        modelPath: loadModelConfig(env, derivedConfig).modelPath,
        extract: extractConfig,
        chunk: chunkConfig,
        weights,
        scanIntervalMs: options.ingestion?.scanIntervalMs ?? scanConfig.intervalMs,
        ...(options.ingestion?.leaseMs === undefined ? {} : { leaseMs: options.ingestion.leaseMs }),
        ...(options.ingestion?.leaseIntervalMs === undefined ? {} : { leaseIntervalMs: options.ingestion.leaseIntervalMs }),
        ...ledgerParts,
        ...(versions === undefined ? {} : { versions }),
        clock,
        log: (line) => stderr.write(`filetto: ${line}\n`),
        ...(options.ingestion?.parts === undefined ? {} : { parts: options.ingestion.parts }),
      });
      ingestion = started;
      if (ledger !== undefined && ledgerParts.fileKeys !== undefined) {
        const uses = openDocumentUses({ ledger, clock });
        const onError = (error: unknown): void => void stderr.write(`filetto: 検索と取得を記録できません: ${reasonOf(error)}\n`);
        documentsOf = (parts, via) =>
          parts.ingestion === undefined || parts.fileKeys === undefined
            ? undefined
            : recordUses(openDocuments({ ingestion: parts.ingestion, source: parts.source, fileKeys: parts.fileKeys, ...documentsConfig, messages }), { uses, via, onError });
        const whole: GuardedParts = { source, fileKeys: ledgerParts.fileKeys, ingestion: started };
        Object.assign(appDeps, { documents: documentsOf(whole, 'rest'), ingestion: started });
        Object.assign(mcpDeps, { documents: documentsOf(whole, 'mcp') });
        const { officeCommand } = previewConfig;
        appDeps.previews = openPreviews({ directory: path.join(derivedConfig.derivedPath, 'previews'), ...(officeCommand === undefined ? {} : { office: { command: officeCommand } }) });
      }
      // 台帳とバージョンの保管より先に止める
      closers.unshift(() => started.stop());
    } catch (error) {
      degraded.push('derived');
      stderr.write(`filetto: 派生物の置き場を開けません。文書の取り込みと検索を行いません(${ENV_DERIVED_PATH}): ${reasonOf(error)}\n`);
    }
  }

  appDeps.mcp = createMcpHttpHandler(mcpDeps);
  if (auth !== undefined) {
    const verify = createTokenVerifier({ ...auth, clock });
    let audit: AccessAudit | undefined;
    const unrecorded = (error: unknown): void => void stderr.write(`filetto: 認可の判定を記録できません: ${reasonOf(error)}\n`);
    try {
      if (ledger !== undefined) audit = openAccessAudit({ ledger, policyVersion: auth.policy.version, clock });
    } catch (error) {
      unrecorded(error);
    }
    const access: AccessControl = {
      async open(authorization) {
        const claims = await verify(authorization);
        if (claims === undefined) return undefined;
        let refused = false;
        const { fileKeys, trash, mover, creator, history } = appDeps;
        const all = { source, ...present({ fileKeys, trash, mover, creator, history, ingestion }) } as GuardedParts;
        const guarded = scopeParts(all, scopeOf(claims, auth.policy), () => (refused = true));
        return {
          parts: { ...guarded, ...present({ documents: documentsOf(guarded, 'rest') }) },
          mcp: { ...present({ trash: guarded.trash, mover: guarded.mover, documents: documentsOf(guarded, 'mcp') }), retention: retentionConfig.retention, clock },
          refused: () => refused,
        };
      },
      record(entry) {
        try {
          if (audit === undefined) throw new Error('台帳を使えません');
          audit.record(entry);
        } catch (error) {
          unrecorded(error);
        }
      },
    };
    appDeps.access = access;
  }
  if (uiConfig !== undefined && uiConfig.uiDir !== null) appDeps.uiDir = uiConfig.uiDir;
  const app = createApp(appDeps);

  let address: { host: string; port: number } | undefined;
  if (mcpStdio) {
    // 標準出力は MCP の応答だけに使う。記録は標準エラー出力へ出す
    const stdio = options.stdio ?? { stdin: process.stdin, stdout: process.stdout };
    const mcpServer = createMcpServer(mcpDeps);
    await mcpServer.connect(new StdioServerTransport(stdio.stdin as never, stdio.stdout as never));
    closers.push(() => mcpServer.close());
    stderr.write('filetto: MCP を標準入出力で待ち受けます\n');
  } else if (options.listen === false) {
    stderr.write('filetto: 起動しました(ポートは開いていません)\n');
  } else {
    const listening = await new Promise<{ httpServer: Server; port: number }>((resolve, reject) => {
      const httpServer = serve({ fetch: app.fetch, port: server.port, hostname: server.host }, (info) => resolve({ httpServer, port: info.port })) as Server;
      httpServer.once('error', reject);
    });
    address = { host: server.host, port: listening.port };
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          listening.httpServer.close(() => resolve());
          listening.httpServer.closeAllConnections();
        }),
    );
    stderr.write(`filetto: 待ち受けを始めました http://${server.host}:${listening.port}${server.basePath}\n`);
  }

  let closed = false;
  const running: Running = {
    mode: mcpStdio ? 'mcp-stdio' : 'http',
    ...(address === undefined ? {} : { address }),
    degraded,
    ...(ingestion === undefined ? {} : { ingestion }),
    handle(request: Request): Promise<Response> {
      // 直接渡された要求には Host が付いていないので、URL から補う
      const headers = new Headers(request.headers);
      if (!headers.has('host')) headers.set('host', new URL(request.url).host);
      return Promise.resolve(app.fetch(new Request(request, { headers })));
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const closer of closers) {
        try {
          await closer();
        } catch {
          // 閉じられなかったものが在っても、残りを閉じる
        }
      }
      try {
        await versions?.close();
      } catch {
        // 同上
      }
      ledger?.close();
    },
  };
  return { ok: true, running };
}
