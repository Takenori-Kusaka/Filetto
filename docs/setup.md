# 利用の手引き

Filetto は、フォルダに置いたファイルを、人には画面で、AI には MCP で検索できるようにするサーバーです。1 人が自分の PC で使う形を既定にしています。

## 要るもの

- Docker(Docker Desktop など)、または Node.js 26 以上
- 初めての起動のときのネットワーク。検索と文字の読み取り(OCR)のモデル約 200 MB を取得します。**ファイルの中身は外へ送りません。** 取得が済めば、つながらない所でも動きます

## Docker で使う

リポジトリを取得して、その中で次を実行します。

```sh
docker compose up -d --build
```

`http://127.0.0.1:8787/` を開くと画面が出ます。文書は `data/files` に置きます。

| 変えたいこと | 方法 |
| --- | --- |
| 文書を置く場所 | 環境変数 `FILETTO_DATA` に、`files` と `trash` を持つフォルダを指します(例 `FILETTO_DATA=D:/filetto docker compose up -d`) |
| ポート | 環境変数 `FILETTO_PORT` |
| そのほかの設定 | `compose.yaml` の `filetto` に `environment` を足します。設定の一覧は下にあります |

`files` と `trash` が無ければ、起動のときに作ります。Linux で自分で作ったフォルダを使うときは、コンテナの中の利用者(UID 1000)が書き込めるようにしてください。

## Node.js で使う

```sh
npm ci
npm run build
npm run build:web
```

必須の設定は 4 つです。どれか 1 つでも無ければ、足りないものを示して起動を中止します。

| 環境変数 | 指すもの |
| --- | --- |
| `FILETTO_SOURCE_PATH` | 文書を置くフォルダ(原本ディレクトリ) |
| `FILETTO_TRASH_PATH` | ゴミ箱のフォルダ。原本ディレクトリの外で、同じドライブ(ボリューム)に置きます |
| `FILETTO_LORE_PATH` | 台帳とバージョンの保管場所。原本ディレクトリの外に置きます |
| `FILETTO_DERIVED_PATH` | 読み取った文字・検索の索引・モデルの置き場。原本ディレクトリの外に置きます |

設定してから `npm start` を実行します。`http://127.0.0.1:8787/` を開くと画面が出ます。

## 置いた文書が検索に出るまで

- 置いた文書は、既定では 60 秒ごとの確認で見つけ、順に読み取ります。急ぐときは `FILETTO_SCAN_INTERVAL_SECONDS` を短くします
- 読めるのは、PDF・Word・Excel・PowerPoint・画像・テキストなどです。スキャンした PDF と画像は OCR で読みます。画像は、45 度までの傾きと左右の反転を直して読みます(画像のファイルだけです。傾きと反転が重なったものは、読めないことがあります)
- まだ検索できないファイルと、読み取れなかったファイルは、検索の画面に件数と理由が出ます

## AI から使う(MCP)

ツールは、検索 `search_documents`、本文の取得 `read_document` と、削除・移動・復元・ゴミ箱の一覧です。**AI も、ファイルの削除と移動ができます。** 削除したものはゴミ箱に入り、既定では 30 日の間、戻せます。

**サーバーを動かしているとき**: MCP のクライアントに、`http://127.0.0.1:8787/mcp`(Streamable HTTP)を登録します。

**サーバーを動かさずに使うとき**: クライアントの設定に、次の形で書きます。上の 4 つの環境変数も渡します。

```json
{
  "mcpServers": {
    "filetto": {
      "command": "node",
      "args": ["<リポジトリの場所>/dist/main.js", "--mcp-stdio"],
      "env": {
        "FILETTO_SOURCE_PATH": "…",
        "FILETTO_TRASH_PATH": "…",
        "FILETTO_LORE_PATH": "…",
        "FILETTO_DERIVED_PATH": "…"
      }
    }
  }
}
```

サーバーと同時に動かしても、文書の読み取りは片方だけが行います。

## 画面の使い方

配置と操作は、Windows 11 のエクスプローラーに合わせています。

- 左の木で場所を選び、中央の一覧をダブルクリックか Enter で開きます。右には、選んだファイルのプレビューが出ます(PDF・画像・Word・Excel・PowerPoint・文字)
- 新しいフォルダーとアップロードは「新規作成」から行います。PC のファイルやフォルダーを、一覧へドラッグしても入ります
- 切り取り・コピー・貼り付け・名前の変更・削除は、上のボタン、右クリック、キー(Ctrl+X・C・V、F2、Delete)のどれでもできます。直前の操作は Ctrl+Z で戻せます
- 削除したものは「ごみ箱」に入り、残りの日数が過ぎるまで復元できます
- 検索は右上の欄に入れて Enter を押します。ファイル名ではなく中身の文章から探し、該当する箇所を右に表示します
- 「共有」は、OS の共有へファイルを渡します。対応していないブラウザでは押せません
- Ctrl+T・Ctrl+W・Ctrl+N はブラウザが使うので、タブは上の「+」と「×」で開閉します
- Word・Excel・PowerPoint を体裁のまま見るには LibreOffice が要ります(Docker のイメージには入っています)。無ければ、読み取った文字だけを出します

## 自分のアプリへ組み込む

- 画面の部品は、見た目を持たないコア(`packages/core`)と、React・Vue・Svelte・DOM のアダプタ(`packages/`)です。見た目を変える例は [`examples/react-customize`](../examples/react-customize/README.md) にあります
- 部品のライセンスは、本体と同じ MIT です。npm などへは公開していないので、リポジトリから取り込みます
- REST API の形は、動いているサーバーの `/api/openapi.json` で得られます
- 自分のアプリと同じオリジンのサブパスへ載せるとき(逆プロキシ)は、`FILETTO_BASE_PATH` にそのパス(例 `/filetto`)を指し、プロキシはパスを削らずに渡します。画面は `/filetto/` で開きます(末尾の `/` が無ければ、付いたほうへ移します)

## 設定の一覧

| 環境変数 | 既定 | 意味 |
| --- | --- | --- |
| `FILETTO_HOST` | `127.0.0.1` | 待ち受けるアドレス |
| `FILETTO_PORT` | `8787` | 待ち受けるポート |
| `FILETTO_BASE_PATH` | なし | 全部の経路を載せるパス |
| `FILETTO_ALLOWED_HOSTS` | なし | 追加で受け付けるホスト名(カンマ区切り) |
| `FILETTO_ALLOWED_ORIGINS` | なし | 要求を受け付ける、ほかのオリジン(カンマ区切り) |
| `FILETTO_TRASH_RETENTION_DAYS` | `30` | ゴミ箱に残す日数。`unlimited` で無期限 |
| `FILETTO_TRASH_SWEEP_INTERVAL_MINUTES` | `60` | 日数の過ぎたものを消す間隔(分) |
| `FILETTO_VERIFY_INTERVAL_MINUTES` | `1440` | 保管したバージョンが壊れていないかを確かめる間隔(分) |
| `FILETTO_MAX_UPLOAD_BYTES` | `1073741824` | アップロードできる 1 つのファイルの大きさの上限(バイト) |
| `FILETTO_SCAN_INTERVAL_SECONDS` | `60` | 文書のフォルダを確かめる間隔(秒) |
| `FILETTO_EXTRACT_CONCURRENCY` | `1` | 同時に読み取る数。増やすとメモリも増えます |
| `FILETTO_EXTRACT_TIMEOUT_SECONDS` | `300` | 1 件の読み取りの上限の時間(秒) |
| `FILETTO_MODEL_PATH` | 派生物の下の `models` | モデルの置き場 |
| `FILETTO_CHUNK_CHARACTERS` | `400` | 検索の単位にする文章の字数 |
| `FILETTO_CHUNK_OVERLAP_CHARACTERS` | `100` | 隣り合う単位の重なりの字数 |
| `FILETTO_SEARCH_WEIGHTS` | `3:7` | 全文検索と、意味の近さの比率 |
| `FILETTO_SEARCH_UNPROCESSED_LIMIT` | `20` | 検索の応答に載せる、まだ検索できないファイルの数 |
| `FILETTO_TEXT_LIMIT_CHARACTERS` | `20000` | 1 回で返す本文の字数の上限 |
| `FILETTO_NOTE_MESSAGES_PATH` | 同梱の文言 | 読み取りの注意の文言を差し替えるファイル |
| `FILETTO_SOFFICE_PATH` | 導入済みの LibreOffice | Word・Excel・PowerPoint の表示に使う LibreOffice の命令(`soffice`。Windows では `soffice.com`)。無ければ、読み取った文字で見せます |
| `FILETTO_UI_PATH` | 同梱の画面 | 画面の静的なファイルの場所 |

## 見せるフォルダを絞る(認可)

ほかのサービスが発行した JWT で、要求ごとに見せるフォルダを絞れます。既定では適用しません。**Filetto は JWT を発行しません。** 発行するサービスは別に要ります。

次の 5 つをすべて設定します。1 つでも欠けていれば、足りないものを示して起動を中止します。

| 環境変数 | 値 |
| --- | --- |
| `FILETTO_AUTH` | `on` |
| `FILETTO_AUTH_PUBLIC_KEYS_PATH` | 署名を確かめる公開鍵のファイル(JWK Set の JSON)。秘密鍵や共有秘密を入れると起動しません |
| `FILETTO_AUTH_ISSUER` | JWT の `iss` と一致させる値 |
| `FILETTO_AUTH_AUDIENCE` | JWT の `aud` に含まれるべき値 |
| `FILETTO_AUTH_POLICY_PATH` | スコープの名前ごとに見せるフォルダを決めるファイル |

ポリシーのファイルの例です。フォルダは文書のフォルダからの相対パスで、`""` は全体を表します。

```json
{ "version": "2026-12-29", "scopes": { "sales": ["営業"], "admin": [""] } }
```

JWT には、期限 `exp` と、次のクレームを入れます。署名の方式は RS256・PS256・ES256・EdDSA だけを受理します。

```json
{ "https://filetto.example/claims": { "scope": ["sales"] } }
```

- 鍵とポリシーは起動のときに読みます。変えたら起動し直してください
- 適用している間は、文書のフォルダの中のリンク(シンボリックリンク・ジャンクション)を無いものとして扱います
- 標準入出力の MCP は使えません(JWT を渡す所が無いため)。`/mcp` を使ってください
- 同梱の画面は JWT を送らないので、適用している間は使えません。自分のアプリから使うときは、`createFilettoClient` の `fetch` を、`Authorization: Bearer <JWT>` を付けるものへ差し替えます。原本や以前のバージョンは、リンクで開くと JWT が付かず 401 になります。`fetchContent(url)` で取得し、受け取った Blob を保存してください(内容の全体をメモリへ載せます)
- 要求ごとの判定は、台帳(`FILETTO_LORE_PATH` の `filetto.db`)の表 `access_audit` に残ります。JWT と利用者の識別子は残しません

## 外から使う

**既定では、起動した PC の中からしか使えません。** ほかの PC から使えるようにすると、届く人の全員が、文書の閲覧・移動・削除をできるようになります。Filetto には利用者の登録もログインも在りません。絞るには、上の「見せるフォルダを絞る」が要ります。

## 控えと、やめるとき

- 控えを取るもの: 文書のフォルダ、ゴミ箱、`FILETTO_LORE_PATH`(台帳とバージョン)。Filetto を止めてから写します。Docker では、最後の 1 つはボリューム `state` の中に在ります
- `FILETTO_DERIVED_PATH` は、消しても作り直されます(文書の数に応じた時間が掛かり、モデルも取得し直します)
- 文書は、置いたままの形でフォルダに残っています。Filetto をやめても、そのまま使えます
