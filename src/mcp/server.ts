import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { Retention } from '../config/retention.js';
import { DocumentError, isSearchable, MAXIMUM_QUERY_LENGTH, MAXIMUM_SEARCH_LIMIT, SEARCH_INCLUDES } from '../documents/index.js';
import type { DocumentErrorCode, Documents } from '../documents/index.js';
import { MoveError } from '../files/index.js';
import type { FileMover } from '../files/index.js';
import { OutsideRootError } from '../storage/index.js';
import { describeTrash, TrashError } from '../trash/index.js';
import type { Trash } from '../trash/index.js';

/**
 * MCP のツール(F-001 基準 3・4・13・14・33〜36、F-003 基準 19〜23。ADR-0005 決定2)。
 * ツールの定義はここ 1 か所で、HTTP(/mcp。ステートレス)と stdio の両方が同じ定義を使う。
 * REST API と同じ層(ゴミ箱・リネームと移動・文書)を呼び、呼び出し経路を 'mcp' として記録する。
 * ファイルの内容を消すツールは置かない(基準 4)。delete_file は、ゴミ箱への移動である。
 */

export interface McpDeps {
  readonly trash?: Trash;
  readonly mover?: FileMover;
  /** 文書の検索と取得。渡さない(取り込みを始めていない)と、そのツールは unavailable を返す */
  readonly documents?: Documents;
  readonly retention?: Retention;
  /** 残日数の計算に使う現在時刻。省略は現在時刻 */
  readonly clock?: () => Date;
}

/** 公開しているツールの名前(この順) */
export const MCP_TOOL_NAMES = ['delete_file', 'move_file', 'restore_file', 'list_trash', 'search_documents', 'read_document'] as const;

type ErrorCode = 'not-found' | 'not-a-file' | 'invalid-name' | 'conflict' | 'outside-root' | 'unavailable' | 'failed' | 'invalid-request' | DocumentErrorCode;

interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

function succeed(value: object): ToolResult {
  const structuredContent = { ...value } as Record<string, unknown>;
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
}

function fail(code: ErrorCode, message: string, details: object = {}): ToolResult {
  const structuredContent = { error: { code, message, ...details } };
  return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent, isError: true };
}

/** 層の誤りを、ツールの結果へ直す。内部の例外の文言は返さない */
function failureOf(error: unknown): ToolResult {
  if (error instanceof OutsideRootError) return fail('outside-root', '原本ディレクトリの外を指すパスは指定できません');
  if (error instanceof TrashError || error instanceof MoveError) {
    if (error.code === 'not-found') return fail('not-found', '指されたファイルまたは項目がありません');
    if (error.code === 'not-a-file') return fail('not-a-file', 'ファイルだけを操作できます');
    if (error.code === 'invalid-name') return fail('invalid-name', '使えない文字か名前が含まれています');
    if (error.code === 'conflict') return fail('conflict', '同じ名前のファイルまたはディレクトリが在るため、実行していません', error.path === undefined ? {} : { path: error.path });
  }
  if (error instanceof DocumentError) return fail(error.code, error.message, error.details);
  return fail('failed', '操作に失敗しました');
}

const unavailable = (): ToolResult => fail('unavailable', 'この操作は設定されていません');

/** ツールを登録した MCP のサーバーを作る */
export function createMcpServer(deps: McpDeps): McpServer {
  const server = new McpServer({ name: 'filetto', version: '0.0.0' });

  server.registerTool(
    'delete_file',
    {
      description:
        'ファイルをゴミ箱へ移動する。内容は消さず、restore_file で元のパスへ戻せる。path は原本ディレクトリからの相対パス(ファイルだけ)',
      inputSchema: { path: z.string() },
    },
    async ({ path }): Promise<ToolResult> => {
      if (deps.trash === undefined) return unavailable();
      try {
        const item = await deps.trash.moveToTrash(path, { via: 'mcp' });
        return succeed({ id: item.id, originalPath: item.originalPath, deletedAt: item.deletedAt, size: item.size });
      } catch (error) {
        return failureOf(error);
      }
    },
  );

  server.registerTool(
    'move_file',
    {
      description:
        'ファイルをリネームまたは移動する。変更前のパスを操作履歴へ記録する。変更後のパスに何かが在れば実行しない。from・to は原本ディレクトリからの相対パス',
      inputSchema: { from: z.string(), to: z.string() },
    },
    async ({ from, to }): Promise<ToolResult> => {
      if (deps.mover === undefined) return unavailable();
      try {
        const result = await deps.mover.move(from, to, { via: 'mcp' });
        return succeed({ kind: result.kind, from: result.from, to: result.to });
      } catch (error) {
        return failureOf(error);
      }
    },
  );

  server.registerTool(
    'restore_file',
    {
      description: 'ゴミ箱の項目を、削除前のパスへ戻す。復元先に同じ名前が在れば実行しない。id は delete_file か list_trash が返した項目の識別子',
      inputSchema: { id: z.string() },
    },
    async ({ id }): Promise<ToolResult> => {
      if (deps.trash === undefined) return unavailable();
      try {
        const item = await deps.trash.restore(id, { via: 'mcp' });
        return succeed({ id: item.id, originalPath: item.originalPath, deletedAt: item.deletedAt, size: item.size });
      } catch (error) {
        return failureOf(error);
      }
    },
  );

  server.registerTool(
    'list_trash',
    {
      description:
        'ゴミ箱の項目(削除の古い順)と、完全削除までの残日数を返す。保持期間が無期限の間は、remainingDays と retentionDays は null。読むだけで、項目は変わらない',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      if (deps.trash === undefined || deps.retention === undefined) return unavailable();
      try {
        const now = (deps.clock ?? (() => new Date()))();
        return succeed(describeTrash(await deps.trash.list(), deps.retention, now));
      } catch (error) {
        return failureOf(error);
      }
    },
  );

  server.registerTool(
    'search_documents',
    {
      description:
        '文書の中身を検索し、候補を点の高い順に返す。候補ごとに、抜粋(text)、ファイル(files の id・name・path)、原本内の場所(location)、読み取りの問題の知らせ(notes)がある。' +
        'preparing が true なら、起動の直後で文書を読み終えていないので、候補が無くても文書が無いとは限らない。pending と failed は、まだ検索できないファイルの数。続きの文は、id と location.range を read_document に渡して読む',
      inputSchema: {
        query: z.string().describe(`検索語。${MAXIMUM_QUERY_LENGTH} 字まで`),
        limit: z.number().int().min(1).max(MAXIMUM_SEARCH_LIMIT).optional().describe('候補の件数。省略は 10'),
        include: z
          .array(z.enum(SEARCH_INCLUDES))
          .optional()
          .describe("足す項目。'match' で、候補ごとの match(words は検索語の言葉をすべて含む、meaning は近い内容)と、ぴったりの文書が無いことを示す weak を返す"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit, include }): Promise<ToolResult> => {
      if (deps.documents === undefined) return unavailable();
      if (!isSearchable(query)) return fail('invalid-request', `検索語は、空白だけではない ${MAXIMUM_QUERY_LENGTH} 字までの文字列にしてください`);
      try {
        return succeed(await deps.documents.search(query, { limit, include }));
      } catch (error) {
        return failureOf(error);
      }
    },
  );

  server.registerTool(
    'read_document',
    {
      description:
        '文書の抽出テキストを返す。id は search_documents が返した files の id。1 回に返せる字数を超えるときは text-too-large と全体の字数(totalCharacters)を返すので、start と length で範囲を指定する',
      inputSchema: {
        id: z.string(),
        start: z.number().int().min(0).optional().describe('始まりの字(0 始まり)。省略は 0'),
        length: z.number().int().min(1).optional().describe('字数。省略は最後まで'),
        revision: z.string().optional().describe('search_documents が返した revision。渡すと、内容が変わっていたときに changed を返す'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ id, start, length, revision }): Promise<ToolResult> => {
      if (deps.documents === undefined) return unavailable();
      try {
        const range = { ...(start === undefined ? {} : { start }), ...(length === undefined ? {} : { length }), ...(revision === undefined ? {} : { revision }) };
        return succeed(await deps.documents.readText(id, range));
      } catch (error) {
        return failureOf(error);
      }
    },
  );

  return server;
}

/**
 * ステートレスの HTTP のハンドラ。要求ごとにサーバーを作り、応答は JSON で返す
 * (サーバーから通知を送り続ける経路を持たない)。Host・Origin の検査は、載せる側(REST API のアプリ)が掛ける
 */
/** 2 つ目の引数を渡すと、その要求だけ、deps の代わりにその部品を使う(認可で範囲を絞った部品) */
export function createMcpHttpHandler(deps: McpDeps): (request: Request, scoped?: McpDeps) => Promise<Response> {
  return async (request: Request, scoped: McpDeps = deps): Promise<Response> => {
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    const server = createMcpServer(scoped);
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close().catch(() => undefined);
    }
  };
}
