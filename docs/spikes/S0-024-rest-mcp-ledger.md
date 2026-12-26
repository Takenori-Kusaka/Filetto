---
id: S0-024
stage: S0 探索
issue: "ADR-0004 決定4 の「REST API の枠組みと MCP サーバーの組み方は、実測のうえ別の判断記録で決める」と、F-001 Task-1 の方針の「台帳をデータベースへ移すかは別の判断記録で決める」"
status: 実測済み(単一の試行。Windows 11、Node.js v26.13.0。node:sqlite の一部だけ v22.24.0 でも実行)
verdict: Hono・Fastify・node:http のどれでも REST の要件(状態コードの返し分け、20MB のストリーム受信、静的配信)は満たせた。公式の MCP の SDK は、1 つのツール定義を stdio と Streamable HTTP の両方から同じ結果で返し、3 つの枠組みのどれとも同じポートに載った。SQLite は複数の表にまたがる更新が原子的で、JSONL は 1 操作を複数行に分けると半端な操作が残った
date: 2026-12-26
---

# S0-024 REST API の枠組み・MCP サーバーの組み方・台帳の置き場の実測

[ADR-0005](../../context/decisions/0005-rest-hono-mcp-official-sdk.md) と [ADR-0006](../../context/decisions/0006-ledger-node-sqlite.md) の材料です。実測は、AI の担い手(Claude Code のセッションが起こした別のエージェント)が行い、結論と推奨を含めない形で報告させました。**スクリプトと出力はリポジトリに入れていません**(作業用の一時ディレクトリにあり、消えます)。下の「スクリプトの所在」は、その一時ディレクトリの中の相対パスです。再現するときは、この記録の手順から書き直します。


結論・推奨は含まない。観測した事実と、観測に基づく得失だけを書く。

## 0. 測定の環境

| 項目 | 値 |
| --- | --- |
| 日付 | 2026-12-26 |
| OS | Windows 11 Pro 10.0.26300(`cmd /c ver` は 10.0.26300.10251)、x64 |
| Node.js | v26.13.0(`process.release.lts` = `Lithium`)。比較用に npm の `node@22` パッケージで v22.24.0 を取得して一部だけ実行 |
| npm | 11.20.0 |
| TypeScript | 7.1.2(`npm view typescript dist-tags` の `latest`。Apache-2.0)。`@types/node` 26.6.12 |
| Vitest | 5.1.2 |
| シェル | Git Bash、curl 8.10.1(HTTP の確認は Node の `fetch` と `node:http` で行い、curl はドキュメントの取得だけに使った) |
| 作業場所 | 作業用の一時ディレクトリ(一時ディレクトリ。ディスクの種類は確かめていない) |
| 試行の数 | **いずれも単一の試行**(起動時間だけ 3 回の中央値を 3〜4 セット)。所要時間はばらつきが大きく、同じ測定で 291ms と 445ms が出た例がある |

型検査の設定(`tsconfig.base.json`): `strict` / `module`・`moduleResolution` = `NodeNext` / `skipLibCheck: false` / `noUncheckedIndexedAccess` / `exactOptionalPropertyTypes` / `verbatimModuleSyntax` / `erasableSyntaxOnly` / `allowImportingTsExtensions` / `noEmit`。
`.ts` は Node v26.13.0 が直接実行した(トランスパイルなし)。その際の警告は出なかった。

## 1. REST の枠組み

### 1.1 版・ライセンス・依存

| | Hono | Fastify | node:http |
| --- | --- | --- | --- |
| 版 | `hono` 5.0.5 + `@hono/node-server` 2.2.0 | `fastify` 5.12.10(静的配信に `@fastify/static` 11.0.0) | Node 組み込み |
| ライセンス(本体) | MIT / MIT | MIT / MIT | Node 本体 |
| `engines.node` | 両方 `>=22.12.0` | 記載なし(`npm view` も取得した package.json も) | — |
| 依存の総数(`npm ls --all --parseable` から根を除く) | 2 | fastify だけ: 48 / `@fastify/static` 込み: 70 | 0 |
| node_modules の大きさ(`du -sk`) | 1,532 KB | 13,337 KB / 21,679 KB | 0 |
| 依存のライセンス(package.json の `license` を集計) | MIT 2 | fastify だけ: MIT 41・BSD-3-Clause 4・ISC 3 / static 込み: MIT 55・ISC 5・BSD-3-Clause 4・**BlueOak-1.0.0 6** | — |
| MIT・Apache-2.0・BSD・ISC 以外 | なし | `@fastify/static` → `glob@14.0.9` の系統の 6 個: `glob` `minimatch@11.0.27` `minipass@7.1.3` `path-scurry@3.0.3` `lru-cache@11.6.8` `@isaacs/nonrecursive-glob-match@1.1.13`(すべて BlueOak-1.0.0)。fastify 本体だけなら無い | — |
| 導入スクリプトを持つ依存(`npm install-scripts ls`) | なし | なし | — |

BlueOak-1.0.0 を AGPL-3.0 の製品へ組み込めるかの法的な判断はしていない(列挙だけ)。

### 1.2 型検査・動作

| 項目 | Hono | Fastify | node:http |
| --- | --- | --- | --- |
| TS 7.1.2 strict・NodeNext(`skipLibCheck:false`) | 通る(exit 0) | 通る(exit 0) | 通る(exit 0) |
| (a) 400・404・409・500・503 の返し分け | できた | できた(下の注) | できた |
| (b) 20MB のストリーム受信 → ディスク、SHA-256 | 一致(サーバー計算・ディスク上とも)。最大チャンク 65,271 バイト、132ms | 一致。同 65,271 バイト、105ms | 一致。同 65,271 バイト、109ms |
| (b) に要った書き方 | `c.req.raw.body`(Web の ReadableStream)を `Readable.fromWeb` で Node のストリームへ変換 | `addContentTypeParser('application/octet-stream', …)` で本文をそのまま渡すパーサを登録し、`req.body` を Readable として扱う | `req` をそのまま `pipeline` |
| (c) 静的配信(`/`・`/index.html`・`/app.js`) | 200。`@hono/node-server/serve-static`。JS は `text/javascript; charset=utf-8` | 200。`@fastify/static`。JS は `application/javascript; charset=utf-8` | 200。MIME の表・ディレクトリ外への参照の拒否・`index.html` の補完を自分で書いた |
| (d) 存在しない経路 | 404(`notFound`) | 404(`setNotFoundHandler`) | 404(自前) |
| `/..%2f..%2fpackage.json` | 404 | 404 | 404(自前の検査) |
| (e) 起動〜最初の応答(プロセスの spawn から `/api/health` の応答まで。3 回の中央値を複数セット) | 134.6 / 128.8 / 136.3 ms | 291.3 / 445.6 / 298.4 / 280.2 ms | 130.9 / 118.9 / 108.1 ms |
| Vitest でポートを開かない試験 | できる。`await app.request('/api/health')` が Response を返す(7 件通過) | できる。`await app.inject({ method, url, payload })`(7 件通過) | 組み込みの手段は無い。`server.listen(0)` の ephemeral ポートへ `fetch`(7 件通過) |
| Node v26.13.0 の警告(`--pending-deprecation --trace-warnings` 付きでも) | stderr 空 | stderr 空 | stderr 空 |
| 最小サーバーの行数(`src/app.ts`。同じ経路の集合) | 54 行 | 52 行 | 73 行 |

注(Fastify で途中に起きたこと): `setErrorHandler` を経路の定義と `await app.register(fastifyStatic)` の**後**に書いた最初の版では、独自のハンドラが使われず、既定の応答(`{"statusCode":500,"error":"Internal Server Error","message":"boom"}`。例外のメッセージを含む)が返った。経路の定義より前へ移すと独自のハンドラが使われた。最初の版の出力は `fastify/drive.errorhandler-after-routes.out.json` に残した。Hono では `onError` を経路の後に書いて効いた。

試験の書き方の例(実行して通ったもの):

```ts
// Hono: test/app.test.ts
const app = buildApp({ ... });
const r = await app.request('/api/files', { method: 'POST', body: JSON.stringify({ name: 'a' }), headers: { 'content-type': 'application/json' } });
expect(r.status).toBe(409);

// Fastify: test/app.test.ts
const app = await buildApp({ ... });
const r = await app.inject({ method: 'POST', url: '/api/files', payload: { name: 'a' } });
expect(r.statusCode).toBe(409);

// node:http: test/app.test.ts
const server = createServer(buildApp({ ... }));
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
expect((await fetch(base + '/api/ready')).status).toBe(503);
```

## 2. MCP サーバー(@modelcontextprotocol/sdk)

### 2.1 版・依存

| 項目 | 観測 |
| --- | --- |
| 版・ライセンス | 1.32.3 / MIT。`engines.node` は `>=18` |
| 依存の総数・大きさ(`@modelcontextprotocol/sdk` と `zod` だけを入れた状態) | 95 パッケージ / 25,069 KB(SDK 本体は 5,975 KB) |
| 依存のライセンス | MIT 85・ISC 7・BSD-3-Clause 2・BSD-2-Clause 1。それ以外は無い |
| peer 依存 | `zod`: `^3.25 \|\| ^4.0`(必須。`peerDependenciesMeta.zod.optional = false`。同じ範囲が `dependencies` にもある) / `@cfworker/json-schema`: `^4.1.1`(任意) |
| 実際に入った zod | 4.6.7(この版でツールの定義と呼び出しが動いた) |
| 使わなくても入る直接の依存 | `express ^5.2.1`、`express-rate-limit`、`cors`、`hono ^4.11.4`、`@hono/node-server ^1.19.9 \|\| ^2.0.5`、`jose`、`ajv`、`ajv-formats`、`eventsource`、`cross-spawn`、`raw-body`、`pkce-challenge`、`zod-to-json-schema` ほか |
| Hono 5 と併用したとき | SDK の `hono ^4.11.4` は 5.x を満たさないため、`hono@5.0.5`(上位)と `hono@4.13.28`(SDK の下)の **2 つが入った**。`@hono/node-server@2.2.0` は 1 つに重複排除された |
| TS 7.1.2 strict・NodeNext(`skipLibCheck:false`) | 通る(exit 0) |

### 2.2 同じツール定義を stdio と Streamable HTTP の両方で返す

- ツールの定義は `mcp/src/tools.ts` の 1 モジュール(17 行、`createMcpServer()` が `McpServer` を返す)。`add`(引数 a・b)、`fail`(`isError: true` を返す)、観測用に `throws`(ハンドラの中で例外を投げる)の 3 つ。
- stdio の起動は `mcp/src/stdio.ts` の 3 行(`createMcpServer().connect(new StdioServerTransport())`)。
- 同じ SDK の `Client` で、`StdioClientTransport` と `StreamableHTTPClientTransport` の両方から接続し、`getServerVersion`・`tools/list`・`tools/call`(5 通り)・未知のメソッドの結果を `isDeepStrictEqual` で比べた。

| HTTP 側の載せ先 | ステートレス | セッションあり | 同じポートの REST(`/api/health`) |
| --- | --- | --- | --- |
| node:http | stdio と完全に一致 | 完全に一致(クライアントがセッション ID を受け取った) | 200 |
| Hono 5.0.5 | 完全に一致 | 完全に一致(同) | 200 |
| Fastify 5.12.10 | 完全に一致 | 完全に一致(同) | 200 |

6 通りとも差分のキーは 0、ホスト側の stderr は空(`mcp/compare.out.txt`)。

### 2.3 REST の枠組みと同じプロセス・同じポートへの同居

3 組とも `/mcp` に載せられた。載せられなかった組は無い。

| 載せ先 | 使った SDK のクラス | 枠組みごとに要ったコード |
| --- | --- | --- |
| node:http | `StreamableHTTPServerTransport`(`handleRequest(req, res, parsedBody?)`) | 経路の分岐 1 行(`host-nodehttp.ts` 全体で 12 行) |
| Hono | `WebStandardStreamableHTTPServerTransport`(`handleRequest(Request): Promise<Response>`) | `app.all('/mcp', (c) => mcp(c.req.raw))` の 1 行(`host-hono.ts` 全体で 10 行) |
| Fastify | `StreamableHTTPServerTransport` | 経路の定義 7 行。`reply.hijack()` で生の応答を SDK へ渡し、Fastify が先に読んで解析した本文を `handleRequest` の第 3 引数へ渡す必要があった(`host-fastify.ts` 全体で 17 行) |

- 枠組みに依らない共通の部分は `mcp/src/mcpHttp.ts` の 53 行(Node 形と Web 形の 2 つのハンドラ、それぞれステートレスとセッションありの両方)。セッションありでは、セッション ID → トランスポートの対応表を自分で持つ。
- SDK の Node 用トランスポートは、内部で `@hono/node-server` を使って Node の req/res を Web の Request/Response へ変換する(型定義のコメントに記載)。

### 2.4 ステートレスとセッション、ローカル専用の設定

| 項目 | 観測(型定義 `webStandardStreamableHttp.d.ts` と実行結果) |
| --- | --- |
| ステートレス | `sessionIdGenerator` を渡さない。応答に `mcp-session-id` が付かない。`initialize` を送らずに `tools/list` を送っても 200 で結果が返った |
| ステートレスの制約 | 1 つのトランスポートを 2 回目の要求に使うと SDK が拒否する(実装のコメント「each request must use a fresh transport」)。要求ごとにサーバーとトランスポートを作った |
| セッションあり | `sessionIdGenerator: () => randomUUID()`。`initialize` の応答に `mcp-session-id` が付く。ヘッダなしの `tools/list` は HTTP 400(`-32000 Bad Request: Server not initialized`)、未知の ID は 404(`-32001 Session not found`) |
| `enableDnsRebindingProtection` | 既定 `false`。型定義で `@deprecated`(「Use external middleware … instead」) |
| `allowedHosts` / `allowedOrigins` | 既定は未指定(検査しない)。同じく `@deprecated` |
| 既定のままの挙動 | `Host: evil.example` も `Origin: http://evil.example` も 200 で結果が返った |
| 有効にしたときの挙動 | `enableDnsRebindingProtection: true` + `allowedHosts: ['127.0.0.1:<port>']` + `allowedOrigins` で、不正な Host は 403(`Invalid Host header`)、不正な Origin は 403(`Invalid Origin header`)。Origin ヘッダの無い要求は通る。`allowedHosts` はポートを含む文字列の完全一致(実装を読んだ) |
| 代わりに用意されているもの | `server/middleware/hostHeaderValidation`(`hostHeaderValidation(hostnames)`・`localhostHostValidation()`)と `createMcpExpressApp({ host })`(既定 `127.0.0.1`、localhost 系なら自動で検査)。**どちらも Express 用**。Hono・Fastify・node:http 用のものは SDK の `dist` に見当たらなかった |
| `enableJsonResponse` | 既定 `false`(応答は `text/event-stream`)。`true` で `application/json` が返った |
| `maxRequestBodySize` | 既定 4,194,304 バイト。5MiB の本文は 413。`parsedBody` を渡す経路(Fastify での載せ方)には適用されないと型定義に記載 |
| `keepAliveMs` | 既定 15000 |

### 2.5 エラーの返り方

| 場合 | クライアント(SDK の `Client`)から見える形 | HTTP の応答 |
| --- | --- | --- |
| ツールが `isError: true` を返す | `callTool` は正常に解決。`{content:[…], isError:true}` | 200、`result.isError = true` |
| ツールのハンドラが例外を投げる | 正常に解決。`{content:[{text:'thrown inside handler'}], isError:true}`(SDK が包む) | 200 |
| 引数がスキーマに合わない | 正常に解決。`isError:true`、本文は `MCP error -32602: Input validation error: …` | 200 |
| 存在しないツール | 正常に解決。`isError:true`、本文は `MCP error -32602: Tool nope not found` | 200 |
| 存在しないメソッド | `McpError`(`code: -32601`)が投げられる | 200、JSON-RPC の `error` |
| 壊れた JSON | — | 400、`-32700 Parse error: Invalid JSON` |
| JSON だが JSON-RPC でない | — | 400、`-32700 Parse error: Invalid JSON-RPC message` |
| `Accept` に両方の型が無い | — | 406、`-32000` |
| `Content-Type` が JSON でない | — | 415、`-32000` |
| PUT | — | 405、`-32000` |
| ステートレスでの GET | — | SSE の接続が開いたまま(3 秒でこちらから切った) |
| ステートレスでの DELETE | — | 200、本文なし |

stdio と HTTP で、上の「クライアントから見える形」はすべて同じだった。

## 3. 台帳の置き場

### 3.1 入手性・安定度

| 項目 | node:sqlite | better-sqlite3 | JSONL |
| --- | --- | --- | --- |
| 版・ライセンス | Node 組み込み。v26.13.0 は SQLite 3.54.0 | 13.2.0 / MIT。SQLite 3.54.1。依存は `node-addon-api@8.9.2`(MIT)の 1 つ。`engines.node` は `>=22` | — |
| 大きさ | 0 | 27,730 KB(8 環境ぶんのビルド済みバイナリ 16,876 KB + SQLite のソース 10,106 KB ほか) | 0 |
| v26.13.0 での import | フラグなしで読める。**警告は出ない**(CJS・ESM とも、`--trace-warnings`・`--pending-deprecation` 付きでも) | 読める。同梱の `prebuilds/win32-x64.node` を使う | — |
| 公式ドキュメントの安定度(v26.13.0 の頁) | `Stability: 1.2 - Release candidate`。履歴「v25.7.0 SQLite is now a release candidate」「v23.4.0, v22.13.0 … no longer behind --experimental-sqlite but still experimental」 | — | — |
| 公式ドキュメントの安定度(v22 の最新 v22.24.0、2026-12-07、LTS Jod) | `Stability: 1.1 - Active development`。フラグは v22.13.0 から不要 | — | — |
| v22.24.0 での実測(npm の `node@22` で取得) | フラグなしで読める。**`ExperimentalWarning: SQLite is an experimental feature and might change at any time` が stderr に出る** | 実行していない | — |
| クラス名 | v26.13.0 は `Database` と `DatabaseSync` の両方(同じもの)。ドキュメントは `DatabaseSync` を DEP0210(v26.11.0、Documentation-only)で非推奨の別名と書く。実行時の警告は出なかった。**v22.24.0 には `Database` が無く `DatabaseSync` だけ** | `default` のコンストラクタ | — |
| Windows での導入 | — | npm 11.20.0 は導入スクリプト(`install: node-gyp rebuild` と表示)を**既定で実行しなかった**。コンパイルなしで動いた。別ディレクトリでスクリプトを許可して `npm rebuild` すると node-gyp と MSBuild が起動したが、ビルド済みがある場合の条件(`binding.gyp` の `prebuild_exists`)で `.node` は作られず 4.8 秒で終わった | — |
| TypeScript の型 | `@types/node` 26.6.12 に含まれる(型検査 exit 0) | 同梱なし(TS7016)。`@types/better-sqlite3` 9.6.0(MIT)を足すと exit 0。型の版(9.x)と本体の版(13.x)は一致していない | — |
| Vitest 5.1.2 からの読み込み | 通る | 通る | — |
| 既定値(実測) | `busy_timeout` = 0 / `synchronous` = 2(FULL) / `foreign_keys` = 1 | `busy_timeout` = 5000 / `synchronous` = 2 / `foreign_keys` = 1 | — |
| `db.transaction()` の補助 | 無い(`typeof` が `undefined`)。`exec('BEGIN')`〜`exec('COMMIT')` と try/catch を自分で書く | ある(型検査で確認。実行での確認はしていない) | — |
| WAL モード | 可(`PRAGMA journal_mode=WAL` が `wal` を返した) | 可(同) | — |

### 3.2 所要時間(1 万件。1 行は約 240 バイト。単一の試行)

| 置き場 | 設定 | 1 件ずつコミット ×1 万 | 1 トランザクションで 1 万 |
| --- | --- | --- | --- |
| node:sqlite | journal=DELETE, synchronous=FULL(既定) | 39,947 ms | 56 ms |
| node:sqlite | WAL, FULL | 24,827 ms | 282 ms |
| node:sqlite | WAL, NORMAL | 2,591 ms | 486 ms |
| better-sqlite3 | DELETE, FULL(既定) | 58,792 ms | 106 ms |
| better-sqlite3 | WAL, FULL | 15,023 ms | 118 ms |
| better-sqlite3 | WAL, NORMAL | 1,073 ms | 156 ms |
| JSONL | `appendFileSync` を 1 行ずつ(fsync なし) | 2,245 ms | 16 ms(1 回の書き込み) |
| JSONL | 開いたままの fd へ `writeSync`(fsync なし) | 59 ms | — |
| JSONL | 開いたままの fd へ `writeSync` + `fsyncSync` を 1 行ずつ | 11,523 ms | 18 ms(1 回の書き込み + fsync 1 回) |

同じ設定での node:sqlite と better-sqlite3 の大小は一定しなかった(DELETE/FULL は前者が速く、WAL は後者が速かった)。1 試行なので、両者の差は誤差の範囲かを判定できない。ファイルの大きさは 2 万行で SQLite 3,772,416 バイト、JSONL 4,866,890 バイト。

### 3.3 追記の途中でプロセスを kill(各 20 回。15〜265ms 後に SIGKILL)

| 置き場・書き方 | 壊れた行・不整合 | 半端な操作 | 備考 |
| --- | --- | --- | --- |
| node:sqlite(5 行を 1 トランザクション)DELETE / WAL | `integrity_check` はすべて ok、再オープンの失敗 0 | 5 行そろっていない操作 0 | 20/20 回で `-journal` または `-wal` のファイルが残っていた。再オープンで自動的に回復した |
| better-sqlite3(同)DELETE / WAL | 同じく 0 | 0 | 18/20、20/20 回で残っていた。同じく回復した |
| JSONL: 1 行を 1 回の `appendFileSync` | 0/20 | — | **末尾の半端な行は再現しなかった** |
| JSONL: 8MB の 1 行を 1 回の `appendFileSync` | 0/20 | — | 再現しなかった |
| JSONL: `createWriteStream` へ連続で書く | 0/20 | — | 再現しなかった |
| JSONL: JSON と改行を別々の `writeSync` で書く | 解析できない行は 0。**末尾に改行が無い状態が 9/20** | — | その状態で次の起動が追記すると 2 件が 1 行につながり、解析できない行になった(`atomic.mjs` で再現: 1 行 494 文字、解析可能 0) |
| JSONL: 1 つの操作を 5 行・5 回の `appendFileSync` で書く | 解析できない行 0 | **5 行そろっていない操作が 18/20 回** | |
| JSONL: 1 つの操作を 1 行にまとめて書く | 0 | 0 | |

確かめられたのはプロセスの強制終了だけ。電源断・OS の停止でどうなるかは試していない。

### 3.4 2 つのプロセスからの同時の書き込み(各 5,000 件。SQLite は synchronous=NORMAL)

| 置き場 | 設定 | エラー(A / B) | 入った行(A / B) | 所要 |
| --- | --- | --- | --- | --- |
| node:sqlite | DELETE、timeout 既定(0) | 581 / 952(`ERR_SQLITE_ERROR`、errcode 5、`database is locked`) | 4,419 / 4,048 | 21.3 s |
| node:sqlite | WAL、timeout 既定(0) | 369 / 551 | 4,631 / 4,449 | 0.31 s |
| node:sqlite | DELETE、`timeout: 5000` | 0 / **1** | 5,000 / 4,999 | 24.8 s |
| node:sqlite | WAL、`timeout: 5000` | 0 / 0 | 5,000 / 5,000 | 0.26 s |
| better-sqlite3 | DELETE、timeout 既定(5000) | 0 / 0 | 5,000 / 5,000 | 26.3 s |
| better-sqlite3 | WAL、timeout 既定(5000) | 0 / 0 | 5,000 / 5,000 | 0.29 s |
| better-sqlite3 | WAL、`timeout: 0` | 508 / 589(`SQLITE_BUSY`) | 4,492 / 4,411 | 0.43 s |
| JSONL | `appendFileSync`、約 250 バイトの行 | 0 / 0 | 5,000 / 5,000。壊れた行 0、内容が混ざった行 0 | 1.6 s |
| JSONL | 同、約 100KB の行 ×400 | 0 / 0 | 400 / 400。壊れた行 0、混ざり 0 | 0.23 s |
| JSONL | 同、約 5MB の行 ×30 | 0 / 0 | 30 / 30。壊れた行 0、混ざり 0 | 0.41 s |

- SQLite はどの場合も `integrity_check` が ok。エラーになった書き込みは入っていない(入った行 + エラー = 試行の数)。
- JSONL の行は書き手が交互に並んだ(切り替わり 9,113 回)。行の順序は書き手の間で決まらない。
- JSONL の同時の追記は Windows の NTFS の一時ディレクトリでの観測。他の OS・ネットワーク上の場所では確かめていない。

### 3.5 複数の表・複数の種類の記録にまたがる更新

「ファイル f1 の全バージョンの行とゴミ箱の行を消し、監査ログを 1 行足す」を試した(`ledger/atomic.mjs`)。

| 置き場 | やり方 | 途中で kill した後 | 完了した後 |
| --- | --- | --- | --- |
| node:sqlite(WAL) | `BEGIN IMMEDIATE` … `COMMIT` | 1 つめの DELETE の後に kill → 再オープンで バージョン 5・ゴミ箱 1・監査 0(元のまま)、`integrity_check` ok | バージョン 0・ゴミ箱 0・監査 1、他のファイルの 3 行は残る |
| node:sqlite | 途中の文がエラー → `ROLLBACK` | 元のまま | — |
| better-sqlite3(WAL) | 同じ | 同じ結果 | 同じ結果 |
| JSONL | 「バージョン削除」「ゴミ箱削除」を 2 行に分けて追記 | 1 行めだけが残った(片方だけ適用された状態) | — |
| JSONL | 1 行の出来事(`{"type":"purge",…}`)として追記 | 行は丸ごと在るか無いか(kill の範囲で)。**元の行はファイルに残り**、読む側が再生のときに打ち消す処理を持つ必要がある | — |
| JSONL | 行を実際に消す: 一時ファイルへ書き直し → fsync → rename | rename の前に kill → 元のファイルは無傷、`.tmp` が残った | f1 の行が消え、`.tmp` は残らない |

- JSONL の書き直しでは、同じプロセスが元のファイルを読み取りで開いたまま rename すると `EPERM: operation not permitted, rename` で失敗した(Windows で実測)。
- JSONL で種類の違う記録(バージョン・ゴミ箱・操作履歴・監査ログ)を 1 つのファイルに載せる場合と、ファイルを分ける場合の比較はしていない。ファイルを分けると、2 つのファイルへの追記は 3.3 の「5 回の追記」と同じ形になる。

## 4. 実行したスクリプトの所在(`s0024` からの相対パス)

| 所在 | 内容 |
| --- | --- |
| `tsconfig.base.json` | 型検査の設定(各候補の `tsconfig.json` が継承) |
| `tools/licenses.mjs` | node_modules のライセンスの集計 |
| `tools/drive.mjs` | REST の 3 候補を実ポートで起動し、起動時間・経路・アップロードを確かめる。出力は `<候補>/drive.out.json`、測り直しは `startup-rerun.out.txt` |
| `hono/src/app.ts` `hono/src/main.ts` `hono/test/app.test.ts` | Hono の最小サーバーと試験 |
| `fastify/src/app.ts` `fastify/src/main.ts` `fastify/test/app.test.ts` | Fastify の同じもの。`fastify-only/` は依存の数を測るためだけ |
| `nodehttp/src/app.ts` `nodehttp/src/main.ts` `nodehttp/test/app.test.ts` | node:http の同じもの |
| `fixtures/public/` `fixtures/blob20mb.bin` | 静的ファイルと 20MB の乱数のバイナリ |
| `mcp/src/tools.ts` | ツールの定義(唯一のモジュール) |
| `mcp/src/stdio.ts` / `mcp/src/mcpHttp.ts` | stdio の起動 / HTTP の共通部分 |
| `mcp/src/host-nodehttp.ts` `host-hono.ts` `host-fastify.ts` | REST と MCP の同居 |
| `mcp/src/compare.ts` → `mcp/compare.out.txt` | stdio と HTTP(3 載せ先 × 2 方式)の結果の比較 |
| `mcp/src/raw.ts` → `mcp/raw.out.txt` | 素の HTTP での応答(エラー・Host/Origin・セッション) |
| `ledger/lib.mjs` | 3 つの置き場の共通の入口 |
| `ledger/bench.mjs` → `ledger/bench.out.txt` | 所要時間 |
| `ledger/writer.mjs` `ledger/kill.mjs` → `ledger/kill.out.txt` | kill の試験 |
| `ledger/concurrent.mjs` → `ledger/concurrent.out.txt` | 2 プロセスの同時の書き込み |
| `ledger/atomic.mjs` → `ledger/atomic.out.txt` | 複数の表にまたがる更新 |
| `ledger/src/types-node.ts` `types-better.ts` `ledger/test/sqlite.test.ts` | 型検査と Vitest からの読み込み |
| `ledger-scripts-approved/` | better-sqlite3 の導入スクリプトを許可したときの確認 |
| `docs-fetch/` | 取得した Node の公式ドキュメント(sqlite の v22・v24・v26 の最新と v26.13.0、deprecations)と `dist/index.json` |
| `node22/` | npm の `node@22`(v22.24.0)。node:sqlite の警告の実測だけに使った |

## 5. 確かめられなかったこと、失敗して回避したこと

確かめられなかったこと:

- BlueOak-1.0.0 の依存を AGPL-3.0 の製品へ組み込めるか(法的な判断はしていない)。
- 各依存のライセンスの本文。集計は package.json の `license` の欄だけに依る。
- 負荷をかけたときの処理量・メモリの使用量(REST の 3 候補とも測っていない)。アップロードがストリームであることの根拠は、チャンクの最大が約 64KB だったことだけ。
- JSONL の末尾の半端な行(JSON の途中で切れた行)。プロセスの kill では、1 回の書き込みで 1 行を書く限り 60 回の試行で 1 度も起きなかった。電源断・OS の停止は試していない。
- SQLite の電源断への耐性(`synchronous` の設定ごとの差)。kill だけを試した。
- better-sqlite3 を、C++ のビルド環境が無い Windows で導入スクリプトを実行させたときの挙動(手元には Visual Studio 2022 Build Tools がある)。npm 11.20.0 より前の、導入スクリプトを既定で実行する npm での挙動も確かめていない。
- better-sqlite3 の Node v22 での動作、`db.transaction()` の実行時の挙動。
- node:sqlite が安定版(Stability 2)になる版。v26.15.1 のドキュメントでも Release candidate。
- MCP の SSE の再開(`eventStore`)、認証、サーバーからの通知、古い HTTP+SSE のトランスポート。
- MCP の SDK に、Express 以外の枠組み向けの Host 検査の部品があるか。`dist/esm/server` の一覧と型定義を見た範囲では無かった(全ファイルを読んではいない)。
- Fastify の `engines.node`(記載が無い)。対応する Node の版はドキュメントで確かめていない。
- HTTP の確認に curl を使っていない(Node の `fetch` と `node:http` のクライアントで行った)。

途中で失敗して回避したこと:

- Fastify の `setErrorHandler` を経路の後に書いた版では独自のハンドラが使われなかった。経路の前へ移した(1.2 の注)。
- `nodejs.org/docs/latest-v26.x/` は v26.15.1 の頁だったため、`/docs/v26.13.0/` の頁を別に取得して手元の版の記述を確かめた。
- Node v22 が手元に無かったため、npm の `node@22` パッケージ(約 87MB)で v22.24.0 を取得した。このパッケージの preinstall スクリプトは npm が実行しなかったが、`node.exe` は配置されており実行できた。
- 最初の `npm install` の出力が並列の実行で混ざったため、版は `npm ls` で取り直した。
- 起動時間は 1 セットめで Fastify が 291ms、直後の再実行で 445ms と開いたため、3 候補を順に 2 セット測り直した(表に全セットを載せた)。

## 6. 観測に基づく得失

### REST

- Hono は依存 2 個・1.5MB。Fastify は本体だけで 48 個・13MB、静的配信を足すと 70 個・22MB。node:http は依存が無い。
- Fastify は静的配信の部品(`@fastify/static`)を足すと BlueOak-1.0.0 の依存が 6 個入る。Hono の静的配信は `@hono/node-server` に含まれ、依存は増えない。node:http は静的配信(MIME、ディレクトリ外の拒否、`index.html` の補完)を自分で書く。
- 起動から最初の応答までは、node:http が 108〜131ms、Hono が 129〜136ms、Fastify が 280〜446ms だった。
- Hono と Fastify はポートを開かずに試験できる(`app.request` / `app.inject`)。node:http は ephemeral ポートを開く。
- バイナリのストリーム受信は、node:http は `req` をそのまま使える。Hono は Web のストリームを Node のストリームへ変換する 1 手が要る。Fastify は content-type ごとにパーサの登録が要る。
- Fastify は JSON スキーマによる本文の検査を持つ(400 を自動で返した)。Hono と node:http の最小実装では検査を手で書いた。
- Fastify はエラーハンドラの登録の順序で挙動が変わった(後に書くと既定の応答になり、例外のメッセージが応答に出た)。Hono では後に書いて効いた。
- Hono 5 は `engines.node >=22.12.0` を宣言している。Fastify は宣言が無い。
- 3 候補とも TypeScript 7.1.2 の strict・NodeNext を通り、Node v26.13.0 で警告を出さなかった。

### MCP

- ツールの定義は 1 モジュールで、stdio と Streamable HTTP の両方から同じ結果が返った。
- 3 つの枠組みのどれにも同じポートの `/mcp` として載った。Hono は 1 行、node:http は分岐 1 行、Fastify は `reply.hijack()` と解析済みの本文の受け渡しを含む 7 行。
- Hono 5 と併用すると、SDK が `hono ^4.11.4` を要求するため hono が 2 つ入る。Fastify・node:http と併用しても、SDK の依存として hono 4 と express 5 は入る。
- Host・Origin の検査は既定で無効。トランスポートの設定は非推奨と表示されており、代わりの部品は Express 用だけが見つかった。Express 以外に載せる場合は検査を自分で書くか、非推奨の設定を使う。
- ステートレスは要求ごとにサーバーとトランスポートを作る。セッションありは対応表を自分で持つ。
- 存在しないツール・引数の不一致・ハンドラの例外は、どれもプロトコルのエラーではなく `isError: true` の結果として返る。プロトコルのエラーとして見えたのは、存在しないメソッドと、HTTP の層の 4xx だけだった。

### 台帳

- node:sqlite は依存が無い。better-sqlite3 は 28MB(8 環境ぶんのバイナリを同梱)と型定義の別パッケージが要る。JSONL は何も要らない。
- node:sqlite は v26.13.0 では警告なし・Release candidate。v22.24.0 では毎回 ExperimentalWarning が stderr に出て、ドキュメントの表示は Active development。サーバーが Node 22 以上を対象にする場合、22 系ではこの警告が出る。
- node:sqlite のクラス名は v22 が `DatabaseSync` だけ、v26 は `Database` が正で `DatabaseSync` は非推奨の別名(文書上)。両方の版で動かすには `DatabaseSync` を使うことになる。
- better-sqlite3 は Windows の Node v26.13.0 でコンパイルなしで入った。導入スクリプトを実行させると node-gyp が起動する(ビルド済みがあるためコンパイルはされなかった)。
- busy timeout の既定は node:sqlite が 0、better-sqlite3 が 5000ms。既定のまま 2 つのプロセスから書くと、node:sqlite は 1 割前後の書き込みが `database is locked` で失敗し、better-sqlite3 は失敗しなかった。node:sqlite も `timeout: 5000` と WAL で失敗 0 になった。ロールバックジャーナル(DELETE)では timeout を設定しても 1 件失敗した。
- node:sqlite にはトランザクションの補助関数が無く、`BEGIN`/`COMMIT`/`ROLLBACK` を自分で書く。better-sqlite3 には `db.transaction()` がある。
- 1 件ずつのコミットは、SQLite の既定(DELETE・FULL)で 1 万件に 40〜59 秒、WAL・NORMAL で 1〜2.6 秒。JSONL は fsync なしで 0.06〜2.2 秒、1 件ごとに fsync して 11.5 秒。1 トランザクションにまとめると、どれも 0.5 秒未満。
- プロセスの kill では、SQLite は 80 回とも整合しており、半端な操作も無かった。JSONL は 1 行を 1 回で書く限り壊れた行が出なかったが、1 つの操作を複数の行に分けると 20 回中 18 回で半端な操作が残り、JSON と改行を分けて書くと 20 回中 9 回で末尾の改行が欠けた。
- 複数の種類の記録にまたがる更新は、SQLite ではトランザクションで原子的になった(kill とエラーの両方で元のまま)。JSONL では、1 行の出来事にまとめて読む側で打ち消すか、一時ファイルへの書き直しと rename が要る。後者は Windows で元のファイルが開かれていると失敗した。
- JSONL は 2 つのプロセスからの同時の追記で行が混ざらなかった(5MB の行まで)。行の順序は決まらない。
