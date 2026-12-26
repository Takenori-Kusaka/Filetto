/**
 * REST API の土台(ADR-0005)。
 * Host と Origin の検査を全経路に掛ける(決定3)。組み込み先のアプリのオリジンは、設定で許したものだけに CORS のヘッダーを返す。
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { OutsideRootError, SourceNotFoundError } from '../storage/index.js';
import type { SourceRoot } from '../storage/index.js';

export interface AppDeps {
  readonly source: SourceRoot;
  /** 完全一致で許す Origin(例 'https://app.example') */
  readonly allowedOrigins?: readonly string[];
  /** 追加で許す Host のホスト名(ポートを除く) */
  readonly allowedHosts?: readonly string[];
}

type ErrorCode = 'outside-root' | 'not-found' | 'internal' | 'forbidden-host' | 'forbidden-origin';
type ErrorStatus = 400 | 403 | 404 | 500;

const LOCAL_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '[::1]'];
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const ALLOWED_METHODS = 'GET, OPTIONS';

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

  app.get('/api/health', (c) => c.json({ status: 'ok' }));

  app.get('/api/files', async (c) => {
    // 検査を先に行う。外を指すパスでは、ディスクに触れない(基準31)
    const path = deps.source.resolve(c.req.query('path') ?? '');
    const entries = await deps.source.list(path);
    return c.json({ path, entries });
  });

  app.notFound((c) => fail(c, 404, 'not-found', '指された経路はありません'));

  app.onError((error, c) => {
    if (error instanceof OutsideRootError) {
      return fail(c, 400, 'outside-root', '原本ディレクトリの外を指すパスは指定できません');
    }
    if (error instanceof SourceNotFoundError) {
      return fail(c, 404, 'not-found', '指されたファイルまたはディレクトリがありません');
    }
    // 内部の例外の文言は返さない
    return fail(c, 500, 'internal', '内部でエラーが起きました');
  });

  return app;
}
