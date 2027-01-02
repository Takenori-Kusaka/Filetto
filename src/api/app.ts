/**
 * REST API の土台(ADR-0005)。
 * Host と Origin の検査を全経路に掛ける(決定3)。組み込み先のアプリのオリジンは、設定で許したものだけに CORS のヘッダーを返す。
 *
 * 経路は、入力と応答の形を zod で定義し、その定義から OpenAPI の文書を出す(ADR-0007 決定2)。
 * 文書(GET /api/openapi.json)が REST API の公開の契約で、利用者のコードとコアの型はこの文書に依る。
 * ベースパス(ADR-0007 決定3)を設定すると、全経路をその下で応答する(逆プロキシで利用者のアプリのサブパスへ載せるため)。
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { matchedRoutes } from 'hono/route';
import type { AccessRecord } from '../auth/index.js';
import type { Retention } from '../config/retention.js';
import { CreateError, MoveError } from '../files/index.js';
import type { CreateErrorCode, FileCreator, FileKeys, FileMover } from '../files/index.js';
import type { History } from '../history/index.js';
import type { McpDeps } from '../mcp/index.js';
import { OutsideRootError, SourceNotFoundError } from '../storage/index.js';
import type { SourceRoot } from '../storage/index.js';
import { isWithin } from '../support/paths.js';
import { describeTrash, TrashError } from '../trash/index.js';
import { DocumentError, isSearchable, MAXIMUM_QUERY_LENGTH, SEARCH_INCLUDES } from '../documents/index.js';
import type { DocumentErrorCode, Documents } from '../documents/index.js';
import type { Ingestion } from '../ingest/index.js';
import { PreviewError } from '../preview/index.js';
import type { Previews } from '../preview/index.js';
import type { Trash } from '../trash/index.js';
import { VersionStoreError } from '../version/index.js';
import type { VersionReadLog, VersionRecord, VersionStore } from '../version/index.js';

/** 経路へ渡す部品のうち、ファイルの名前か中身に触れるもの */
export type AppParts = Pick<AppDeps, 'source' | 'trash' | 'mover' | 'creator' | 'history' | 'fileKeys' | 'documents' | 'ingestion'>;

export interface AccessControl {
  /** Authorization ヘッダーの値から、この要求で使う部品を作る。受理できなければ undefined(401 を返す) */
  open(authorization: string | undefined): Promise<RequestAccess | undefined>;
  /** 要求 1 回につき 1 回呼ぶ。例外を投げない */
  record(entry: AccessRecord): void;
}

export interface RequestAccess {
  readonly parts: AppParts;
  readonly mcp: McpDeps;
  /** この要求の中で、範囲の外を指されたか */
  refused(): boolean;
}

export interface AppDeps {
  readonly source: SourceRoot;
  /** 完全一致で許す Origin(例 'https://app.example') */
  readonly allowedOrigins?: readonly string[];
  /** 追加で許す Host のホスト名(ポートを除く) */
  readonly allowedHosts?: readonly string[];
  /** 全経路を載せるパス。'' か、'/' で始まり末尾に '/' の無いパス(loadServerConfig が整えた値)。省略は '' */
  readonly basePath?: string;
  /** ゴミ箱。渡さないと、削除の経路は 503 を返す */
  readonly trash?: Trash;
  /** 保持期間(設定から渡す)。渡さないと、ゴミ箱の一覧の経路は 503 を返す */
  readonly retention?: Retention;
  /** 残日数の計算に使う現在時刻。省略は現在時刻 */
  readonly clock?: () => Date;
  /** リネームと移動。渡さないと、その経路は 503 を返す */
  readonly mover?: FileMover;
  /** フォルダーの作成・アップロード・コピー。渡さないと、その経路は 503 を返す */
  readonly creator?: FileCreator;
  /** 操作履歴。渡さないと、履歴を読む経路は 503 を返す */
  readonly history?: History;
  /** バージョンの保管。渡さない(開けなかった)と、バージョンの経路は 503 を返す。ほかの経路は応答を続ける */
  readonly versions?: VersionStore;
  /** パス → fileKey の対応。バージョンの経路に要る */
  readonly fileKeys?: FileKeys;
  /** 取得に失敗したバージョンの記録先 */
  readonly versionReadLog?: VersionReadLog;
  /** 文書の検索。渡さない(取り込みを始めていない)と、検索の経路は 503 を返す */
  readonly documents?: Documents;
  /** 検索の準備の状態。渡さないと、一覧に readiness が付かず、/api/readiness は 503 を返す */
  readonly ingestion?: Pick<Ingestion, 'preparing' | 'unprocessed' | 'readiness'>;
  /** 文書の変換と縮小表示。渡さないと、その経路は 409(no-preview)を返す */
  readonly previews?: Previews;
  /** MCP のハンドラ(src/mcp の createMcpHttpHandler)。渡すと <basePath>/mcp に載る。Host・Origin の検査は、ほかの経路と同じに掛かる */
  readonly mcp?: (request: Request, scoped?: McpDeps) => Promise<Response>;
  /** 認可。渡すと、/api/ と /mcp に JWT を求め、見せる範囲を絞った部品だけを経路へ渡す */
  readonly access?: AccessControl;
  /** 画面(参照実装)の、まとめた静的なファイルのディレクトリ(index.html を持つ)。渡さないと、画面の経路は 404 */
  readonly uiDir?: string;
}

export interface ApiRoute {
  readonly method: string;
  /** ベースパスを除いたパス */
  readonly path: string;
}

type ErrorCode = 'outside-root' | 'not-found' | 'internal' | 'forbidden-host' | 'forbidden-origin' | 'invalid-request' | 'not-a-file' | 'not-a-directory' | 'trash-unavailable' | 'conflict' | 'files-unavailable' | 'history-unavailable' | 'versions-unavailable' | 'version-corrupted' | 'search-unavailable' | 'unauthorized' | 'no-preview' | Exclude<CreateErrorCode, 'failed'> | DocumentErrorCode;
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 500 | 503;

const CREATE_ERROR_STATUS: Readonly<Record<Exclude<CreateErrorCode, 'failed'>, ErrorStatus>> = { 'not-found': 404, conflict: 409, 'into-itself': 400, 'invalid-name': 400, 'too-large': 413 };
const DOCUMENT_ERROR_STATUS: Readonly<Record<DocumentErrorCode, ErrorStatus>> = { 'not-found': 404, 'not-ready': 409, 'no-text': 409, changed: 409, 'text-too-large': 413 };

/** ヘッダーの filename* に書ける形(RFC 8187)。encodeURIComponent が残す記号も符号化する */
const encodeRfc8187 = (value: string): string => encodeURIComponent(Buffer.from(value, 'utf8').toString('utf8')).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

const LOCAL_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '[::1]'];
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const ALLOWED_METHODS = 'GET, POST, DELETE, OPTIONS';

const ErrorSchema = z
  .object({ error: z.object({ code: z.string(), message: z.string() }) })
  .openapi('Error');

const EntrySchema = z
  .object({
    id: z.string().optional().openapi({ description: '文書の ID(検索の応答と同じ)。ファイルだけが持つ' }),
    name: z.string(),
    path: z.string(),
    kind: z.enum(['file', 'directory']),
    size: z.number(),
    modifiedAt: z.string(),
    readiness: z
      .enum(['ready', 'pending', 'failed'])
      .optional()
      .openapi({ description: '検索できるか。include=readiness のときだけ、ファイルが持つ。pending は、処理待ちか、まだ走査していない' }),
    readinessReason: z.string().optional().openapi({ description: "readiness が failed のときだけ。失敗の種別。'unsupported' は対象外の形式" }),
  })
  .openapi('Entry');

const errorResponse = (description: string) => ({ description, content: { 'application/json': { schema: ErrorSchema } } });

const healthRoute = createRoute({
  method: 'get',
  path: '/api/health',
  responses: {
    200: { description: 'サーバーが応答できる', content: { 'application/json': { schema: z.object({ status: z.literal('ok') }) } } },
  },
});

const filesRoute = createRoute({
  method: 'get',
  path: '/api/files',
  request: {
    query: z.object({
      path: z
        .string()
        .optional()
        .openapi({ param: { name: 'path', in: 'query' }, description: '原本ディレクトリからの相対パス。省略は原本ディレクトリ' }),
      include: z
        .literal('readiness')
        .optional()
        .openapi({ param: { name: 'include', in: 'query' }, description: "応答に足す項目。'readiness' で、ファイルごとの readiness を返す" }),
    }),
  },
  responses: {
    200: {
      description: 'ディレクトリの一覧',
      content: { 'application/json': { schema: z.object({ path: z.string(), entries: z.array(EntrySchema) }) } },
    },
    400: errorResponse('入力が定義に合わない(invalid-request)、または原本ディレクトリの外を指すパス(outside-root)'),
    404: errorResponse('指されたディレクトリが無い'),
  },
});

const TrashItemSchema = z
  .object({
    id: z.string(),
    originalPath: z.string(),
    deletedAt: z.string(),
    size: z.number(),
    kind: z.literal('directory').optional().openapi({ description: 'フォルダーの項目だけが持つ' }),
  })
  .openapi('TrashItem');

const deleteFileRoute = createRoute({
  method: 'delete',
  path: '/api/files',
  description: 'ファイルをゴミ箱へ移動する。内容は消さない',
  request: {
    query: z.object({
      path: z.string().openapi({ param: { name: 'path', in: 'query' }, description: '原本ディレクトリからの相対パス(ファイル)' }),
    }),
  },
  responses: {
    200: { description: 'ゴミ箱へ移動した項目', content: { 'application/json': { schema: TrashItemSchema } } },
    400: errorResponse('入力が定義に合わない(invalid-request)、ファイルでない(not-a-file)、または原本ディレクトリの外を指すパス(outside-root)'),
    404: errorResponse('指されたファイルが無い'),
    503: errorResponse('ゴミ箱が設定されていない'),
  },
});

const ConflictSchema = z
  .object({ error: z.object({ code: z.string(), message: z.string(), path: z.string() }) })
  .openapi('Conflict');

const restoreRoute = createRoute({
  method: 'post',
  path: '/api/trash/{id}/restore',
  description: 'ゴミ箱の項目を、削除前のパスへ戻す。復元先に何かが在れば戻さない',
  request: {
    params: z.object({
      id: z.string().openapi({ param: { name: 'id', in: 'path' }, description: '項目の識別子(削除の応答の id)' }),
    }),
  },
  responses: {
    200: { description: '戻した項目', content: { 'application/json': { schema: TrashItemSchema } } },
    404: errorResponse('指された項目がゴミ箱に無い'),
    409: { description: '復元先に同じ名前のファイルまたはディレクトリが在る。error.path は復元先のパス', content: { 'application/json': { schema: ConflictSchema } } },
    503: errorResponse('ゴミ箱が設定されていない'),
  },
});

const TrashListSchema = z
  .object({
    retention: z.enum(['days', 'unlimited']),
    retentionDays: z.number().int().nullable(),
    items: z.array(TrashItemSchema.extend({ remainingDays: z.number().int().nullable() })),
  })
  .openapi('TrashList');

const trashListRoute = createRoute({
  method: 'get',
  path: '/api/trash',
  description:
    'ゴミ箱の項目(削除の古い順)と、完全削除までの残日数。保持期間が無期限の間は、remainingDays と retentionDays は null。読み取りだけで、項目を消さない',
  responses: {
    200: { description: 'ゴミ箱の一覧', content: { 'application/json': { schema: TrashListSchema } } },
    503: errorResponse('ゴミ箱または保持期間が設定されていない'),
  },
});

const MoveResultSchema = z.object({ kind: z.enum(['rename', 'move']), from: z.string(), to: z.string() }).openapi('MoveResult');

const moveRoute = createRoute({
  method: 'post',
  path: '/api/files/move',
  description: 'ファイルをリネームまたは移動する。同じディレクトリの中ならリネーム、違えば移動として操作履歴へ記録する。変更後のパスに何かが在れば動かさない',
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            from: z.string().openapi({ description: '動かすファイル(原本ディレクトリからの相対パス)' }),
            to: z.string().openapi({ description: '変更後のパス(原本ディレクトリからの相対パス)' }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: '動かした結果',
      content: { 'application/json': { schema: MoveResultSchema } },
    },
    400: errorResponse('入力が定義に合わない(invalid-request)、ファイルでない(not-a-file)、使えない名前(invalid-name)、または原本ディレクトリの外を指すパス(outside-root)'),
    404: errorResponse('指されたファイルが無い'),
    409: { description: '変更後のパスに同じ名前のファイルまたはディレクトリが在る。error.path は変更後のパス', content: { 'application/json': { schema: ConflictSchema } } },
    503: errorResponse('リネームと移動が設定されていない'),
  },
});

/** 新しいものを作る 3 つの経路に共通の誤り */
const createErrors = {
  400: errorResponse('入力が定義に合わない(invalid-request)、使えない名前(invalid-name)、または原本ディレクトリの外を指すパス(outside-root)'),
  409: { description: '先のパスに同じ名前のファイルまたはフォルダーが在る。error.path は先のパス', content: { 'application/json': { schema: ConflictSchema } } },
  503: errorResponse('フォルダーの作成・アップロード・コピーが設定されていない'),
};

const createFolderRoute = createRoute({
  method: 'post',
  path: '/api/folders',
  description: '空のフォルダーを作る。途中のフォルダーが無ければ、それも作る',
  request: {
    body: { required: true, content: { 'application/json': { schema: z.object({ path: z.string().openapi({ description: '作るフォルダー(原本ディレクトリからの相対パス)' }) }) } } },
  },
  responses: {
    201: { description: '作ったフォルダー', content: { 'application/json': { schema: z.object({ path: z.string() }).openapi('CreatedFolder') } } },
    ...createErrors,
    404: errorResponse('見せる範囲の外を指すパス'),
  },
});

const uploadRoute = createRoute({
  method: 'post',
  path: '/api/files/content',
  description: '本文の内容でファイルを置く。受け取り終えるまで、一覧には現れない。先のパスに何かが在れば置かない',
  request: {
    query: z.object({ path: z.string().openapi({ param: { name: 'path', in: 'query' }, description: '置くパス(原本ディレクトリからの相対パス)' }) }),
    body: { required: true, content: { 'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) } } },
  },
  responses: {
    201: {
      description: '置いたファイル',
      content: { 'application/json': { schema: z.object({ path: z.string(), size: z.number().int(), sha256: z.string() }).openapi('UploadedFile') } },
    },
    ...createErrors,
    404: errorResponse('見せる範囲の外を指すパス'),
    413: errorResponse('1 つのファイルの上限を超える(too-large)'),
  },
});

const copyRoute = createRoute({
  method: 'post',
  path: '/api/files/copy',
  description: 'ファイルまたはフォルダー(中の項目ごと)をコピーする。シンボリックリンクは写さない。先のパスに何かが在ればコピーしない',
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            from: z.string().openapi({ description: '元(原本ディレクトリからの相対パス)' }),
            to: z.string().openapi({ description: '先(原本ディレクトリからの相対パス)' }),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'コピーした結果',
      content: { 'application/json': { schema: z.object({ kind: z.enum(['file', 'directory']), from: z.string(), to: z.string() }).openapi('CopyResult') } },
    },
    ...createErrors,
    400: errorResponse('入力が定義に合わない(invalid-request)、使えない名前(invalid-name)、フォルダーを自分自身かその中へコピーする(into-itself)、または原本ディレクトリの外を指すパス(outside-root)'),
    404: errorResponse('元が無い'),
  },
});

const moveFolderRoute = createRoute({
  method: 'post',
  path: '/api/folders/move',
  description: 'フォルダーを、中の項目ごとリネームまたは移動する。中のファイルの識別子とバージョンは引き継ぐ。変更後のパスに何かが在れば動かさない',
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            from: z.string().openapi({ description: '動かすフォルダー(原本ディレクトリからの相対パス)' }),
            to: z.string().openapi({ description: '変更後のパス(原本ディレクトリからの相対パス)' }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: '動かした結果',
      content: { 'application/json': { schema: MoveResultSchema } },
    },
    400: errorResponse(
      '入力が定義に合わない(invalid-request)、フォルダーでない(not-a-directory)、自分自身かその中へ動かす(into-itself)、使えない名前(invalid-name)、または原本ディレクトリの外を指すパス(outside-root)',
    ),
    404: errorResponse('指されたフォルダーが無い'),
    409: { description: '変更後のパスに同じ名前のファイルまたはフォルダーが在る。error.path は変更後のパス', content: { 'application/json': { schema: ConflictSchema } } },
    503: errorResponse('リネームと移動が設定されていない'),
  },
});

const deleteFolderRoute = createRoute({
  method: 'delete',
  path: '/api/folders',
  description: 'フォルダーを、中の項目ごと 1 つの項目としてゴミ箱へ移動する。内容は消さない',
  request: {
    query: z.object({
      path: z.string().openapi({ param: { name: 'path', in: 'query' }, description: '原本ディレクトリからの相対パス(フォルダー)' }),
    }),
  },
  responses: {
    200: { description: 'ゴミ箱へ移動した項目', content: { 'application/json': { schema: TrashItemSchema } } },
    400: errorResponse('入力が定義に合わない(invalid-request)、フォルダーでない(not-a-directory)、または原本ディレクトリの外を指すパス(outside-root)'),
    404: errorResponse('指されたフォルダーが無い'),
    503: errorResponse('ゴミ箱が設定されていない'),
  },
});

const HISTORY_LIMIT_MAX = 1000;

const OperationSchema = z
  .object({
    seq: z.number().int(),
    at: z.string(),
    kind: z.enum(['delete', 'restore', 'rename', 'move', 'create-folder', 'upload', 'copy']),
    pathBefore: z.string(),
    pathAfter: z.string().nullable(),
    via: z.enum(['rest', 'mcp']),
  })
  .openapi('Operation');

const historyRoute = createRoute({
  method: 'get',
  path: '/api/history',
  description: '操作履歴(削除・復元・リネーム・移動・フォルダーの作成・アップロード・コピー)。新しい順。読み取りだけで、記録を消す・書き換える経路は無い',
  request: {
    query: z.object({
      limit: z
        .string()
        .regex(/^[1-9][0-9]*$/)
        .refine((value) => Number(value) <= HISTORY_LIMIT_MAX)
        .optional()
        .openapi({ param: { name: 'limit', in: 'query' }, description: '返す件数(1 以上 1000 以下の整数。省略は 100)' }),
    }),
  },
  responses: {
    200: { description: '操作履歴', content: { 'application/json': { schema: z.object({ items: z.array(OperationSchema) }) } } },
    400: errorResponse('入力が定義に合わない'),
    503: errorResponse('操作履歴が設定されていない'),
  },
});

const versionPathQuery = z.object({
  path: z.string().openapi({ param: { name: 'path', in: 'query' }, description: '原本ディレクトリからの相対パス(ファイル)' }),
});

const VersionSchema = z
  .object({ versionId: z.string(), savedAt: z.string(), size: z.number().int(), contentHash: z.string() })
  .openapi('Version');

const versionListRoute = createRoute({
  method: 'get',
  path: '/api/versions',
  description: 'ファイルの保管済みのバージョンの一覧(保管した順)',
  request: { query: versionPathQuery },
  responses: {
    200: {
      description: 'バージョンの一覧',
      content: { 'application/json': { schema: z.object({ path: z.string(), versions: z.array(VersionSchema) }) } },
    },
    400: errorResponse('入力が定義に合わない(invalid-request)、または原本ディレクトリの外を指すパス(outside-root)'),
    404: errorResponse('そのファイルに、保管済みのバージョンが無い'),
    503: errorResponse('バージョンの保管領域を使えない'),
  },
});

const versionContentRoute = createRoute({
  method: 'get',
  path: '/api/versions/{versionId}',
  description:
    'バージョンの内容。取り出した内容の SHA-256 を保存時のハッシュと照合し、一致しなければ内容を返さない。読み取りだけで、バージョンを消す・巻き戻す経路は無い',
  request: {
    params: z.object({
      versionId: z.string().openapi({ param: { name: 'versionId', in: 'path' }, description: 'バージョンの識別子(一覧の versionId)' }),
    }),
    query: versionPathQuery,
  },
  responses: {
    200: {
      description: 'バージョンの内容(バイト列)',
      content: { 'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) } },
    },
    400: errorResponse('入力が定義に合わない(invalid-request)、または原本ディレクトリの外を指すパス(outside-root)'),
    404: errorResponse('そのバージョンが無い'),
    500: errorResponse('取り出した内容が、保存時のハッシュと一致しない、または取り出せない(version-corrupted)。内容は返さない'),
    503: errorResponse('バージョンの保管領域を使えない'),
  },
});

const LocationSchema = z
  .union([
    z.object({
      status: z.literal('known'),
      label: z.string().openapi({ description: '最初の位置の、人に見せる名前' }),
      positions: z
        .array(z.object({ kind: z.string() }).catchall(z.union([z.string(), z.number(), z.array(z.number())])))
        .openapi({ description: '原本内の位置。kind ごとに欄が違う(page-box: page, box / image-quad: points / sheet-cell: sheet, row, columns / slide: slide / ordinal: index)' }),
      range: z.object({ start: z.number(), length: z.number() }).openapi({ description: '本文(/api/documents/{id}/text)の上の範囲' }),
    }),
    z.object({ status: z.literal('unknown') }),
  ])
  .openapi('Location');

const searchRoute = createRoute({
  method: 'get',
  path: '/api/search',
  request: {
    query: z.object({
      q: z
        .string()
        .refine(isSearchable)
        .openapi({ param: { name: 'q', in: 'query' }, description: `検索語。空白だけは不可。${MAXIMUM_QUERY_LENGTH} 字まで` }),
      limit: z
        .string()
        .regex(/^([1-9][0-9]?|100)$/)
        .optional()
        .openapi({ param: { name: 'limit', in: 'query' }, description: '候補の件数(1〜100)。省略は 10' }),
      include: z
        .enum(SEARCH_INCLUDES)
        .optional()
        .openapi({ param: { name: 'include', in: 'query' }, description: "応答に足す項目。'match' で、候補ごとの match と、全体の weak を返す" }),
    }),
  },
  responses: {
    200: {
      description: '候補(点の高い順)と、まだ検索できないファイル',
      content: {
        'application/json': {
          schema: z
            .object({
              mode: z.enum(['hybrid', 'text-only']).openapi({ description: 'text-only は、埋め込みを使えず全文検索だけで返したとき' }),
              preparing: z.boolean().openapi({ description: '起動してから最初の走査が済んでいない。在る文書が、候補にも未処理にも出ないことが在る' }),
              pending: z.number().openapi({ description: '未処理のファイルの数' }),
              failed: z.number().openapi({ description: '抽出に失敗したファイルの数' }),
              unprocessed: z.array(z.object({ path: z.string(), reason: z.string().openapi({ description: "'pending' は処理待ち。ほかは失敗の種別" }) })),
              weak: z.boolean().optional().openapi({ description: 'include=match のときだけ。検索語の言葉をすべて含む箇所が無く、意味もあまり近くない' }),
              hits: z.array(
                z
                  .object({
                    text: z.string(),
                    score: z.number(),
                    revision: z.string().openapi({ description: '内容の版。内容が変わると変わる。ファイルの識別子ではない' }),
                    files: z.array(z.object({ id: z.string(), name: z.string(), path: z.string() }).openapi('DocumentFile')),
                    location: LocationSchema,
                    match: z
                      .enum(['words', 'meaning'])
                      .optional()
                      .openapi({ description: 'include=match のときだけ。words は検索語の言葉をすべて含む。meaning は意味が近いか、言葉の一部だけを含む' }),
                    notes: z.array(z.object({ code: z.enum(['unreadable', 'glyph-remaining']), message: z.string(), location: LocationSchema }).openapi('Note')),
                  })
                  .openapi('SearchHit'),
              ),
            })
            .openapi('SearchResult'),
        },
      },
    },
    400: errorResponse('検索語または件数が範囲の外'),
    503: errorResponse('文書の取り込みと検索を使えない'),
  },
});

const readinessRoute = createRoute({
  method: 'get',
  path: '/api/readiness',
  description: '検索の準備の様子。検索をせずに、準備中と失敗の件数だけを知るためのもの',
  responses: {
    200: {
      description: '値の意味は、検索の応答の同じ名前の項目と同じ',
      content: { 'application/json': { schema: z.object({ preparing: z.boolean(), pending: z.number(), failed: z.number() }).openapi('Readiness') } },
    },
    503: errorResponse('文書の取り込みと検索を使えない'),
  },
});

const documentIdParam = z.object({ id: z.string().openapi({ param: { name: 'id', in: 'path' }, description: 'ファイルの安定 ID(検索の応答の files の id)' }) });
const revisionQuery = z
  .string()
  .optional()
  .openapi({ param: { name: 'revision', in: 'query' }, description: '検索の応答の revision。渡すと、内容が変わっていたときに 409(changed)を返す' });

const documentTextRoute = createRoute({
  method: 'get',
  path: '/api/documents/{id}/text',
  description: '抽出テキスト。字数は Unicode のコードポイントで数える。1 回に返せる字数を超えるときは本文を返さず、全体の字数を知らせる',
  request: {
    params: documentIdParam,
    query: z.object({
      start: z
        .string()
        .regex(/^(0|[1-9][0-9]{0,14})$/)
        .optional()
        .openapi({ param: { name: 'start', in: 'query' }, description: '始まりの字(0 始まり)。省略は 0' }),
      length: z
        .string()
        .regex(/^[1-9][0-9]{0,14}$/)
        .optional()
        .openapi({ param: { name: 'length', in: 'query' }, description: '字数(1 以上)。省略は最後まで' }),
      revision: revisionQuery,
    }),
  },
  responses: {
    200: {
      description: '抽出テキスト',
      content: {
        'application/json': {
          schema: z
            .object({
              id: z.string(),
              name: z.string(),
              path: z.string(),
              revision: z.string(),
              status: z.enum(['ok', 'unreadable']).openapi({ description: 'unreadable は、読み取れなかった文字が在るとき' }),
              totalCharacters: z.number(),
              start: z.number(),
              text: z.string(),
            })
            .openapi('DocumentText'),
        },
      },
    },
    400: errorResponse('範囲の指定が定義に合わない'),
    404: errorResponse('そのファイルが無い(ゴミ箱に在るものも)'),
    409: errorResponse('まだ読み取っていない(not-ready)、抽出テキストが無い(no-text。error.reason に理由)、または内容が変わった(changed)'),
    413: errorResponse('1 回に返せる字数を超える(text-too-large)。error.totalCharacters に全体の字数'),
    503: errorResponse('文書の取り込みと検索を使えない'),
  },
});

const documentContentRoute = createRoute({
  method: 'get',
  path: '/api/documents/{id}/content',
  description: '原本の内容。開かずに保存する形で返す(置かれた HTML を、この画面と同じ出どころの文書として動かさないため)',
  request: { params: documentIdParam, query: z.object({ revision: revisionQuery }) },
  responses: {
    200: { description: '原本の内容(バイト列)', content: { 'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) } } },
    404: errorResponse('そのファイルが無い(ゴミ箱に在るものも)'),
    409: errorResponse('内容が変わった(changed)'),
    503: errorResponse('文書の取り込みと検索を使えない'),
  },
});

const previewRoute = <const P extends string, const M extends string>(path: P, type: M, description: string) =>
  createRoute({
    method: 'get',
    path,
    description,
    request: { params: documentIdParam, query: z.object({ revision: revisionQuery }) },
    responses: {
      200: { description: '表示用の内容(バイト列)', content: { [type]: { schema: z.string().openapi({ format: 'binary' }) } } },
      404: errorResponse('そのファイルが無い(ゴミ箱に在るものも)'),
      409: errorResponse('内容が変わった(changed)、または作れない(no-preview。error.reason に unsupported・unavailable・failed・timeout のどれか)'),
      503: errorResponse('文書の取り込みと検索を使えない'),
    },
  });
const documentPreviewRoute = previewRoute('/api/documents/{id}/pdf', 'application/pdf', 'Word・Excel・PowerPoint の文書を PDF に変換したもの');
const documentThumbnailRoute = previewRoute('/api/documents/{id}/thumbnail', 'image/png', 'PDF と Office 文書の 1 ページ目、または画像を、長辺 256 画素までに縮めたもの');

const documentViewRoute = createRoute({
  method: 'post',
  path: '/api/documents/{id}/views',
  description: '画面が該当箇所を表示したことを記録する。時刻と安定 ID だけを手元の台帳に残す',
  request: { params: documentIdParam },
  responses: {
    204: { description: '記録した' },
    404: errorResponse('そのファイルが無い(ゴミ箱に在るものも)'),
    503: errorResponse('文書の取り込みと検索を使えない'),
  },
});

const openapiRoute = createRoute({
  method: 'get',
  path: '/api/openapi.json',
  responses: {
    200: { description: 'この REST API の OpenAPI の文書', content: { 'application/json': { schema: z.object({}).passthrough() } } },
  },
});

/** package.json の版。文書の info.version に使う */
function packageVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const version = (parsed as { version?: unknown }).version;
    return typeof version === 'string' && version !== '' ? version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const apiRoutes = new WeakMap<Hono, readonly ApiRoute[]>();

/** 公開している API の経路の一覧(ベースパスを除いたパス)。ミドルウェアは含まない */
export function listApiRoutes(app: Hono): readonly ApiRoute[] {
  return apiRoutes.get(app) ?? [];
}

function fail(c: Context, status: ErrorStatus, code: ErrorCode, message: string): Response {
  return c.json({ error: { code, message } }, status);
}

/** Host ヘッダーからポートを除いたホスト名 */
function hostnameOf(host: string): string {
  const value = host.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value : value.slice(0, end + 1);
  }
  const colon = value.indexOf(':');
  return colon === -1 ? value : value.slice(0, colon);
}

const UI_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.map': 'application/json',
};
/**
 * 画面を、ほかのオリジンのページの枠の中へ埋め込ませない。読み込むのは、自分のオリジンの資産だけ。
 * 'wasm-unsafe-eval' は、スキャンした PDF の画像を復号する部品(pdf.js の WebAssembly)に要る。文字列からの JavaScript の実行は許さない
 * style-src の hash は「中身が空の style 要素」だけを指す。Fluent UI は空の要素を作り、規則をスクリプト(CSSOM)から足す。中身を持つ style 要素は許さない
 */
const EMPTY_STYLE_HASH = `'sha256-${createHash('sha256').digest('base64')}'`;
const UI_CSP = `default-src 'self'; style-src 'self' ${EMPTY_STYLE_HASH}; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'self'`;

/** 要求のパスから、uiDir からの相対のパス(assets/…)を取り出す。解釈できなければ null */
function uiAssetPath(requestPath: string, basePath: string): string | null {
  try {
    const decoded = decodeURIComponent(requestPath.slice(basePath.length + 1));
    return decoded.includes('\0') ? null : decoded;
  } catch {
    return null;
  }
}

/** uiRoot の中のファイルだけを返す。外へ出る指定と、在ないファイルは 404 */
async function serveUiFile(c: Context, uiRoot: string, relative: string | null): Promise<Response> {
  const missing = (): Response => fail(c, 404, 'not-found', '指された経路はありません');
  if (relative === null) return missing();
  const file = path.resolve(uiRoot, relative);
  const inside = path.relative(uiRoot, file);
  if (inside === '' || !isWithin(file, uiRoot)) return missing();
  if (relative !== 'index.html' && !inside.split(path.sep).join('/').startsWith('assets/')) return missing();
  let body: Buffer;
  try {
    if (!(await fs.promises.stat(file)).isFile()) return missing();
    body = await fs.promises.readFile(file);
  } catch {
    return missing();
  }
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      'Content-Type': UI_CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Security-Policy': UI_CSP,
      'X-Content-Type-Options': 'nosniff',
      // 資産の名前は内容のハッシュを含む。含まない index.html と条文(licenses.txt)は毎回確かめさせる
      'Cache-Control': relative === 'index.html' || relative === 'assets/licenses.txt' ? 'no-cache' : 'public, max-age=31536000, immutable',
    },
  });
}

/** 認可を適用していても、JWT を求めない経路 */
const OPEN_API_PATHS = ['/api/health', '/api/openapi.json'];
const UI_ROUTES = ['', '/', '/assets/*'];

/** 要求に合う経路の形(ベースパスを除いた、OpenAPI の書き方)。無ければ undefined */
function routeOf(c: Context, basePath: string): string | undefined {
  // '*' は、すべての要求に掛かる検査
  const found = matchedRoutes(c).findLast((route) => !route.path.endsWith('*') || route.path === `${basePath}/assets/*`);
  return found?.path.slice(basePath.length).replace(/:([^/]+)/g, '{$1}');
}

export function createApp(deps: AppDeps): Hono {
  const allowedHosts = new Set([...LOCAL_HOSTS, ...(deps.allowedHosts ?? []).map((host) => host.toLowerCase())]);
  const allowedOrigins = new Set(deps.allowedOrigins ?? []);
  const app = new Hono();

  app.use('*', async (c, next) => {
    const host = c.req.header('host');
    if (host === undefined || !allowedHosts.has(hostnameOf(host))) {
      return fail(c, 403, 'forbidden-host', 'この Host からの要求は受け付けません');
    }
    const origin = c.req.header('origin');
    if (origin === undefined) {
      await next();
      return;
    }
    if (!LOCAL_ORIGIN.test(origin) && !allowedOrigins.has(origin)) {
      return fail(c, 403, 'forbidden-origin', 'この Origin からの要求は受け付けません');
    }
    if (c.req.method === 'OPTIONS' && c.req.header('access-control-request-method') !== undefined) {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': ALLOWED_METHODS,
          'Access-Control-Allow-Headers': c.req.header('access-control-request-headers') ?? 'Content-Type',
          Vary: 'Origin',
        },
      });
    }
    await next();
    c.res.headers.set('Access-Control-Allow-Origin', origin);
    c.res.headers.append('Vary', 'Origin');
  });

  const basePath = deps.basePath ?? '';
  const accessOf = new WeakMap<Request, RequestAccess>();
  const { access } = deps;
  /** 認可を適用しているときは、この要求のために絞った部品だけを返す。絞っていなければ、部品を渡さずに失敗する */
  const partsOf = (c: Context): AppParts => (access === undefined ? deps : openedFor(c).parts);
  const openedFor = (c: Context): RequestAccess => {
    const opened = accessOf.get(c.req.raw);
    if (opened === undefined) throw new Error('認可を確かめていない要求です');
    return opened;
  };
  if (access !== undefined) {
    app.use('*', async (c, next) => {
      const requested = c.req.path;
      // 画面の静的なファイルと、起動の確認・API の文書のほかは、すべて JWT を求める
      const isApi = requested.startsWith(`${basePath}/api/`) || requested === `${basePath}/mcp`;
      const route = routeOf(c, basePath);
      if (OPEN_API_PATHS.some((open) => requested === `${basePath}${open}`) || (!isApi && (route === undefined || UI_ROUTES.includes(route)))) {
        await next();
        return undefined;
      }
      const entry = { via: route === '/mcp' ? 'mcp' : 'rest', route: route === undefined ? 'unknown' : `${c.req.method} ${route}` } as const;
      const opened = await access.open(c.req.header('authorization'));
      if (opened === undefined) {
        access.record({ ...entry, decision: 'unauthorized' });
        const refusal = fail(c, 401, 'unauthorized', '認可の情報(JWT)を受理できません');
        refusal.headers.set('WWW-Authenticate', 'Bearer');
        return refusal;
      }
      accessOf.set(c.req.raw, opened);
      await next();
      access.record({ ...entry, decision: opened.refused() ? 'out-of-scope' : 'allowed' });
      return undefined;
    });
  }
  const api = new OpenAPIHono({
    // 入力が経路の定義に合わないとき。項目の名前だけを返し、受け取った値は返さない
    defaultHook: (result, c) => {
      if (result.success) return undefined;
      const names = [...new Set(result.error.issues.map((issue) => issue.path.map(String).join('.')).filter((name) => name !== ''))];
      return fail(c, 400, 'invalid-request', `入力が経路の定義に合いません: ${names.join(', ')}`);
    },
  });

  api.openapi(healthRoute, (c) => c.json({ status: 'ok' as const }, 200));

  api.openapi(filesRoute, async (c) => {
    // 検査を先に行う。外を指すパスでは、ディスクに触れない(基準31)
    const { source, fileKeys, ingestion } = partsOf(c);
    const { path: requested = '', include } = c.req.valid('query');
    const path = source.resolve(requested);
    const entries = await source.list(path);
    // まだ割り当ての無いものが在るときだけ書き込む
    const unnamed = fileKeys === undefined ? [] : entries.filter((entry) => entry.kind === 'file' && fileKeys.find(entry.path) === undefined);
    if (unnamed.length > 0) fileKeys?.together(() => unnamed.forEach((entry) => fileKeys.assign(entry.path)));
    const files = include === undefined ? [] : entries.filter((entry) => entry.kind === 'file').map((entry) => entry.path);
    const states = new Map((ingestion?.readiness(files) ?? []).map((state, index) => [files[index], state]));
    const readinessOf = (target: string) => {
      const state = states.get(target);
      return { ...optional('readiness', state?.state), ...optional('readinessReason', state?.state === 'failed' ? state.reason : undefined) };
    };
    return c.json(
      { path, entries: entries.map((entry) => ({ ...entry, ...(fileKeys === undefined || entry.kind !== 'file' ? {} : { id: fileKeys.assign(entry.path) }), ...readinessOf(entry.path) })) },
      200,
    );
  });

  api.openapi(deleteFileRoute, async (c) => {
    const { trash } = partsOf(c);
    if (trash === undefined) return fail(c, 503, 'trash-unavailable', 'ゴミ箱が設定されていません') as never;
    const item = await trash.moveToTrash(c.req.valid('query').path);
    return c.json({ id: item.id, originalPath: item.originalPath, deletedAt: item.deletedAt, size: item.size }, 200);
  });

  api.openapi(restoreRoute, async (c) => {
    const { trash } = partsOf(c);
    if (trash === undefined) return fail(c, 503, 'trash-unavailable', 'ゴミ箱が設定されていません') as never;
    return c.json({ ...(await trash.restore(c.req.valid('param').id)) }, 200);
  });

  api.openapi(trashListRoute, async (c) => {
    const { trash } = partsOf(c);
    const { retention } = deps;
    if (trash === undefined || retention === undefined) {
      return fail(c, 503, 'trash-unavailable', 'ゴミ箱または保持期間が設定されていません') as never;
    }
    const now = (deps.clock ?? (() => new Date()))();
    const listing = describeTrash(await trash.list(), retention, now);
    return c.json({ retention: listing.retention, retentionDays: listing.retentionDays, items: listing.items.map((item) => ({ ...item })) }, 200);
  });

  api.openapi(moveRoute, async (c) => {
    const { mover } = partsOf(c);
    if (mover === undefined) return fail(c, 503, 'files-unavailable', 'リネームと移動が設定されていません') as never;
    const { from, to } = c.req.valid('json');
    const result = await mover.move(from, to, { via: 'rest' });
    return c.json({ kind: result.kind, from: result.from, to: result.to }, 200);
  });

  api.openapi(moveFolderRoute, async (c) => {
    const { mover } = partsOf(c);
    if (mover === undefined) return fail(c, 503, 'files-unavailable', 'リネームと移動が設定されていません') as never;
    const { from, to } = c.req.valid('json');
    return c.json({ ...(await mover.moveFolder(from, to, { via: 'rest' })) }, 200);
  });

  api.openapi(deleteFolderRoute, async (c) => {
    const { trash } = partsOf(c);
    if (trash === undefined) return fail(c, 503, 'trash-unavailable', 'ゴミ箱が設定されていません') as never;
    return c.json({ ...(await trash.moveFolderToTrash(c.req.valid('query').path)) }, 200);
  });

  const creatorUnavailable = (c: Context): Response => fail(c, 503, 'files-unavailable', 'フォルダーの作成・アップロード・コピーが設定されていません');

  api.openapi(createFolderRoute, async (c) => {
    const { creator } = partsOf(c);
    if (creator === undefined) return creatorUnavailable(c) as never;
    return c.json(await creator.createFolder(c.req.valid('json').path, { via: 'rest' }), 201);
  });

  api.openapi(uploadRoute, async (c) => {
    const { creator } = partsOf(c);
    if (creator === undefined) return creatorUnavailable(c) as never;
    const length = c.req.header('content-length');
    const content = c.req.raw.body === null ? Readable.from([]) : Readable.fromWeb(c.req.raw.body as never);
    const expected = length === undefined || !/^[0-9]+$/.test(length) ? {} : { expectedSize: Number(length) };
    return c.json(await creator.upload(c.req.valid('query').path, content, { via: 'rest', ...expected }), 201);
  });

  api.openapi(copyRoute, async (c) => {
    const { creator } = partsOf(c);
    if (creator === undefined) return creatorUnavailable(c) as never;
    const { from, to } = c.req.valid('json');
    return c.json(await creator.copy(from, to, { via: 'rest' }), 201);
  });

  api.openapi(historyRoute, (c) => {
    const { history } = partsOf(c);
    if (history === undefined) return fail(c, 503, 'history-unavailable', '操作履歴が設定されていません') as never;
    const { limit } = c.req.valid('query');
    const items = history.list(limit === undefined ? {} : { limit: Number(limit) }).map((record) => ({ ...record }));
    return c.json({ items }, 200);
  });

  api.openapi(searchRoute, async (c) => {
    const { documents } = partsOf(c);
    if (documents === undefined) return documentsUnavailable(c) as never;
    const { q, limit, include } = c.req.valid('query');
    const result = await documents.search(q, { ...optional('limit', limit === undefined ? undefined : Number(limit)), ...optional('include', include === undefined ? undefined : [include]) });
    return c.json(result as never, 200) as never;
  });

  api.openapi(readinessRoute, (c) => {
    const { ingestion } = partsOf(c);
    if (ingestion === undefined) return documentsUnavailable(c) as never;
    const unprocessed = ingestion.unprocessed();
    const pending = unprocessed.filter((file) => file.reason === 'pending').length;
    return c.json({ preparing: ingestion.preparing(), pending, failed: unprocessed.length - pending }, 200);
  });

  const documentsUnavailable = (c: Context): Response => fail(c, 503, 'search-unavailable', '文書の検索を使えません');
  const optional = <K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } => (value === undefined ? {} : ({ [key]: value } as { [P in K]?: V }));

  api.openapi(documentTextRoute, async (c) => {
    const { documents } = partsOf(c);
    if (documents === undefined) return documentsUnavailable(c) as never;
    const { start, length, revision } = c.req.valid('query');
    const range = { ...optional('start', start === undefined ? undefined : Number(start)), ...optional('length', length === undefined ? undefined : Number(length)) };
    return c.json(await documents.readText(c.req.valid('param').id, { ...range, ...optional('revision', revision) }), 200);
  });

  api.openapi(documentContentRoute, async (c) => {
    const { documents } = partsOf(c);
    if (documents === undefined) return documentsUnavailable(c) as never;
    const document = await documents.readContent(c.req.valid('param').id, optional('revision', c.req.valid('query').revision));
    return new Response(Readable.toWeb(await document.open()) as ReadableStream, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(document.size),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeRfc8187(document.name)}`,
        'X-Content-Type-Options': 'nosniff',
      },
    }) as never;
  });

  const respondPreview = async (c: Context, type: string, id: string, revision: string | undefined, make: 'pdf' | 'thumbnail'): Promise<Response> => {
    const { documents } = partsOf(c);
    if (documents === undefined) return documentsUnavailable(c);
    const document = await documents.readContent(id, { ...optional('revision', revision), purpose: 'preview' });
    if (deps.previews === undefined) throw new PreviewError('unavailable', '表示用の内容を作る設定がありません');
    const bytes = await deps.previews[make]({ name: document.name, contentHash: await document.contentHash(), open: () => document.open() });
    return new Response(new Uint8Array(bytes), { status: 200, headers: { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' } });
  };
  api.openapi(documentPreviewRoute, (c) => respondPreview(c, 'application/pdf', c.req.valid('param').id, c.req.valid('query').revision, 'pdf') as never);
  api.openapi(documentThumbnailRoute, (c) => respondPreview(c, 'image/png', c.req.valid('param').id, c.req.valid('query').revision, 'thumbnail') as never);

  api.openapi(documentViewRoute, async (c) => {
    const { documents } = partsOf(c);
    if (documents === undefined) return documentsUnavailable(c) as never;
    await documents.view(c.req.valid('param').id);
    return c.body(null, 204);
  });

  /** そのパスのファイルの fileKey と、保管済みのバージョン。応答を返すべきときは Response */
  const versionsOf = async (c: Context, requested: string): Promise<Response | { fileKey: string; path: string; records: readonly VersionRecord[] }> => {
    const { source, fileKeys } = partsOf(c);
    if (deps.versions === undefined || fileKeys === undefined) {
      return fail(c, 503, 'versions-unavailable', 'バージョンの保管領域を使えません');
    }
    // 検査を先に行う。外を指すパスでは、何も読まない(基準 31)
    const path = source.resolve(requested);
    const fileKey = fileKeys.find(path);
    const records = fileKey === undefined ? [] : await deps.versions.list(fileKey);
    if (fileKey === undefined || records.length === 0) return fail(c, 404, 'not-found', '保管済みのバージョンがありません');
    return { fileKey, path, records };
  };

  api.openapi(versionListRoute, async (c) => {
    const found = await versionsOf(c, c.req.valid('query').path);
    if (found instanceof Response) return found as never;
    const versions = found.records.map((record) => ({
      versionId: record.versionId,
      savedAt: record.savedAt,
      size: record.size,
      contentHash: record.contentHash,
    }));
    return c.json({ path: found.path, versions }, 200);
  });

  api.openapi(versionContentRoute, async (c) => {
    const found = await versionsOf(c, c.req.valid('query').path);
    if (found instanceof Response) return found as never;
    const { versionId } = c.req.valid('param');
    const record = found.records.find((candidate) => candidate.versionId === versionId);
    if (record === undefined) return fail(c, 404, 'not-found', '指されたバージョンがありません') as never;
    const corrupted = (reason: 'hash-mismatch' | 'unreadable'): Response => {
      try {
        deps.versionReadLog?.record({ fileKey: found.fileKey, versionId, reason });
      } catch {
        // 記録できなくても、内容は返さない
      }
      return fail(c, 500, 'version-corrupted', '保管済みのバージョンの内容を確かめられないため、内容を返しません');
    };
    let content: Uint8Array;
    try {
      content = await (deps.versions as VersionStore).read(found.fileKey, versionId);
    } catch (error) {
      if (error instanceof VersionStoreError && error.code === 'failed') return corrupted('unreadable') as never;
      throw error;
    }
    // 内容を返す前に、保存時のハッシュと照合する(基準 25)
    if (createHash('sha256').update(content).digest('hex') !== record.contentHash) return corrupted('hash-mismatch') as never;
    return c.body(new Uint8Array(content).buffer as ArrayBuffer, 200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(content.byteLength),
    }) as never;
  });

  api.openapi(openapiRoute, (c) =>
    c.json(
      api.getOpenAPI31Document({
        openapi: '3.1.0',
        info: { title: 'Filetto', version: packageVersion() },
        servers: [{ url: basePath === '' ? '/' : basePath }],
      }) as unknown as Record<string, unknown>,
      200,
    ),
  );

  // MCP は REST の API の一覧にも OpenAPI の文書にも載せない(別の約束事)。上の Host・Origin の検査は掛かる
  const { mcp } = deps;
  if (mcp !== undefined) app.all(`${basePath}/mcp`, (c) => (access === undefined ? mcp(c.req.raw) : mcp(c.req.raw, openedFor(c).mcp)));

  // 画面(参照実装)。REST の API の一覧にも OpenAPI の文書にも載せない。上の Host・Origin の検査は掛かる
  if (deps.uiDir !== undefined) {
    const uiRoot = path.resolve(deps.uiDir);
    // 画面は相対の場所で部品を読むので、末尾の / が無いと届かない(F-005 基準 13)
    if (basePath !== '') app.get(basePath, (c) => c.redirect(`${basePath}/${new URL(c.req.url).search}`));
    app.get(`${basePath}/`, (c) => serveUiFile(c, uiRoot, 'index.html'));
    app.get(`${basePath}/assets/*`, (c) => serveUiFile(c, uiRoot, uiAssetPath(c.req.path, basePath)));
  }

  if (basePath === '') app.route('/', api);
  else app.route(basePath, api);
  apiRoutes.set(
    app,
    [healthRoute, filesRoute, deleteFileRoute, moveRoute, moveFolderRoute, createFolderRoute, deleteFolderRoute, uploadRoute, copyRoute, trashListRoute, restoreRoute, historyRoute, versionListRoute, versionContentRoute, searchRoute, readinessRoute, documentTextRoute, documentContentRoute, documentPreviewRoute, documentThumbnailRoute, documentViewRoute, openapiRoute].map((route) => ({ method: route.method.toUpperCase(), path: route.path })),
  );

  app.notFound((c) => fail(c, 404, 'not-found', '指された経路はありません'));

  app.onError((error, c) => {
    if (error instanceof DocumentError) {
      return c.json({ error: { code: error.code, message: error.message, ...error.details } }, DOCUMENT_ERROR_STATUS[error.code] as 409);
    }
    if (error instanceof PreviewError) {
      return c.json({ error: { code: 'no-preview', message: error.message, reason: error.reason } }, 409);
    }
    if (error instanceof OutsideRootError) {
      return fail(c, 400, 'outside-root', '原本ディレクトリの外を指すパスは指定できません');
    }
    if (error instanceof SourceNotFoundError) {
      return fail(c, 404, 'not-found', '指されたファイルまたはディレクトリがありません');
    }
    if (error instanceof TrashError) {
      if (error.code === 'not-found') return fail(c, 404, 'not-found', '指されたファイルがありません');
      if (error.code === 'not-a-file') return fail(c, 400, 'not-a-file', 'ファイルだけを削除できます');
      if (error.code === 'not-a-directory') return fail(c, 400, 'not-a-directory', error.message);
      if (error.code === 'conflict') {
        return c.json(
          { error: { code: 'conflict', message: '復元先に同じ名前のファイルまたはディレクトリがあります', path: error.path ?? '' } },
          409,
        );
      }
    }
    if (error instanceof MoveError) {
      if (error.code === 'not-found') return fail(c, 404, 'not-found', '指されたファイルがありません');
      if (error.code === 'not-a-file') return fail(c, 400, 'not-a-file', 'ファイルだけを動かせます');
      if (error.code === 'not-a-directory' || error.code === 'into-itself' || error.code === 'invalid-name') return fail(c, 400, error.code, error.message);
      if (error.code === 'conflict') {
        return c.json(
          { error: { code: 'conflict', message: '変更後のパスに同じ名前のファイルまたはディレクトリがあります', path: error.path ?? '' } },
          409,
        );
      }
    }
    if (error instanceof CreateError && error.code !== 'failed') {
      return c.json({ error: { code: error.code, message: error.message, ...(error.path === undefined ? {} : { path: error.path }) } }, CREATE_ERROR_STATUS[error.code] as 409);
    }
    if (error instanceof VersionStoreError) {
      if (error.code === 'unavailable') return fail(c, 503, 'versions-unavailable', 'バージョンの保管領域を使えません');
      if (error.code === 'not-found') return fail(c, 404, 'not-found', '指されたバージョンがありません');
    }
    // 本文を JSON として読めないとき(枠組みが 400 の例外を投げる)
    if (error instanceof HTTPException && error.status === 400) {
      return fail(c, 400, 'invalid-request', '入力が経路の定義に合いません: 本文');
    }
    // 内部の例外の文言は返さない
    return fail(c, 500, 'internal', '内部でエラーが起きました');
  });

  return app;
}
