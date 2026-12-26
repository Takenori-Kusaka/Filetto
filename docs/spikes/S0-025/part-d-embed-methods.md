# Part D: 組み込み UI を配る方式の調査(iframe・埋め込みスクリプト・マイクロフロントエンド・HTML over the wire・Wasm・過去の方式・その他)

- 確認日: 特記の無い URL はすべて **2026-12-26** に確認した。
- 確認の方法: 大半は**検索結果に含まれる当該ページ本文の抜粋**で確かめた(ページ全文の取得は Metabase の 1 ページだけ)。抜粋に無い細部は書いていない。
- 出所の印: `[一次]` = 公式ドキュメント・仕様・当事者のリポジトリ/ブログ。`[二次]` = 第三者の解説・ブログ。`[未取得]` = 今回ページを取得していない(末尾の「確かめられなかったこと」に再掲)。
- 範囲外(別担当): Web Components、ヘッドレス UI、コア + ラッパー、shadcn レジストリ、個別のファイルマネージャ/検索/ビューア製品、Local Network Access の本体。
- 採否の推奨はしていない。候補・事実・得失だけを並べる。

---

## 1. iframe の埋め込み

### 1.1 方式の型

| 型 | 代表的な採用製品 | 利用者の組み込み方 | カスタマイズの手段と範囲 | 別オリジンのサーバーとの接続 | 主な制約 |
| --- | --- | --- | --- | --- | --- |
| A. 素の `<iframe src>` + URL パラメータ | Figma の埋め込み(`embed.figma.com`)、Grafana のパネル共有、Metabase の静的(ゲスト)埋め込み、Calendly の素の iframe | HTML を 1 行貼る | URL のクエリ(テーマ・表示/非表示)。CSS は届かない | iframe の中身はサーバーと同一オリジンなので CORS は要らない | 高さ固定、テーマの動的切替ができない、モーダルが枠内 |
| B. iframe + postMessage の契約(メッセージ型を文書化) | Figma Embed API(Embed Kit 2.0)、giscus(`setConfig`)、Looker、OneDrive File Picker v8 | iframe を置き、`contentWindow.postMessage` と `message` の受信を自分で書く | メッセージで設定・操作・イベント購読 | 同上 | 契約の版管理が要る。origin の検証を利用者が書く |
| C. iframe を生成する JS SDK(`embedXxx({mountPoint})`) | Superset Embedded SDK、Looker Embed SDK、StackBlitz SDK、YouTube IFrame Player API、Typeform embed、Cal.com embed | npm か script で SDK を入れ、関数を呼ぶ | SDK の引数(`dashboardUiConfig` など)、戻り値のハンドルのメソッド | 同上。認証はトークンを利用者のバックエンドが取って渡す型が多い | SDK の版と iframe の中身の版の整合 |
| D. iframe RPC ライブラリの上に載せる | Penpal、Comlink、Zoid / post-robot(PayPal のボタン) | ライブラリが props/関数を iframe へ渡す | 関数呼び出しとして公開した範囲 | 同上 | 依存が 1 つ増える。両側に同じライブラリが要る |
| E. ハイブリッド(カスタム要素/フレームワーク部品の殻 + 中は iframe) | Salesforce Lightning Out 2.0、Metabase のモジュール埋め込み(Web Components)、Stripe Elements | `<script>` + カスタム要素、または npm のコンポーネント | 属性・設定オブジェクト・テーマ API。中の DOM へは届かない | 同上 | 利用者から見ると Web Component だが、制約は iframe のもの |

### 1.2 製品ごとの事実

- **Figma Embed Kit 2.0 / Embed API** [一次]: 埋め込みは `<iframe src="https://embed.figma.com/{design|board|proto}/:file_key">`。クエリでテーマ(light/dark/システム追従)、UI の非表示、ページの固定を指定する。プロトタイプの制御は `iframe.contentWindow.postMessage({type:"NAVIGATE_FORWARD"}, "https://www.figma.com")` 型。**メッセージを受け付ける埋め込み元オリジンを OAuth アプリへ登録し、`client-id` をクエリに付ける**(登録したオリジンとしか送受信しない)。
  - https://developers.figma.com/docs/embeds/embed-kit-2.0 / https://developers.figma.com/docs/embeds/embed-api / https://developers.figma.com/docs/embeds/embed-figma-file
- **Superset Embedded SDK** [一次]: `npm install @superset-ui/embedded-sdk`、`embedDashboard({id, supersetDomain, mountPoint, fetchGuestToken, dashboardUiConfig})`。`mountPoint` は「iframe を入れられる任意の HTML 要素」。ゲストトークンは**利用者のバックエンド**が Superset の `/api/v1/security/guest_token/` を呼んで取り、クライアントから直接呼ばない。戻り値のハンドルで状態の取得・フィルタ変更の購読・iframe の制御ができる。
  - https://superset.apache.org/user-docs/using-superset/embedding
- **Metabase**(具体例として)
  - 埋め込みは 2 系統: **モジュール埋め込み**(個別の部品)と**フルアプリ埋め込み**(Metabase 全体を iframe に入れる) [一次]。https://www.metabase.com/docs/v0.65/embedding/introduction.md
  - モジュール埋め込みの実装手段は 2 つ: **Web Components**(`<script defer src="https://<metabase>/app/embed.js">` + `defineMetabaseConfig({instanceUrl, theme, ...})` + `<metabase-dashboard>` などの要素。ビルド不要でフレームワークを問わない)と **React SDK**(レイアウトの自作とプラグインでの挙動変更ができる) [一次]。同 URL と https://www.metabase.com/docs/latest/embedding/dashboard
  - 「Embedded Analytics JS」は v56 で入った名前で、**React SDK の上に作られ、React を要しない**。ダッシュボード、質問、クエリビルダ、コレクションのブラウザ、AI チャットを選べる [一次]。https://www.metabase.com/releases/metabase-56 / https://www.metabase.com/docs/v0.57/embedding/embedded-analytics-js
  - 管理画面で **CORS の許可オリジンを登録する**。`localhost` は既定で許可され、セルフホストでは `MB_DISABLE_CORS_ON_LOCALHOST` で止められる [一次・全文取得]。https://www.metabase.com/docs/latest/embedding/embedded-analytics-js
  - 認証: SSO(JWT/SAML。Pro/Enterprise)か、ゲスト(サーバーが署名した JWT を `token` 属性へ入れる、または `guestEmbedProviderUri` を埋め込み側が呼ぶ) [一次]。https://www.metabase.com/docs/latest/embedding/dashboard
  - 機能差の表(React SDK / JS / Interactive / Static / Public): 「Custom layouts」「Customize behavior with plugins」は **React SDK だけ**、「Advanced theming」「個別部品の埋め込み」は SDK と JS の両方 [一次の複製。フォークのリポジトリ上の docs]。https://github.com/nuvolos-cloud/metabase/blob/master/docs/embedding/introduction.md
  - **`<metabase-dashboard>` が内部で iframe を使うこと自体は、今回取得した範囲の公式ドキュメントの文面では確かめられなかった**(末尾に再掲)。
- **Salesforce Lightning Out 2.0**(ハイブリッドの確かな例) [一次]: Winter '26 で GA。ホストのページに JS ライブラリと `lightning-out-application` 要素を置く。**各部品は iframe に入り、その iframe が closed shadow DOM の根になる**。ホストとのやり取りは `window.postMessage()` を包んだカスタムイベント(開発者からは `EventTarget`/`CustomEvent`)。旧 Lightning Out(Beta)はホストのページへ直接描画しており、ホストの CSS/JS との衝突と悪意あるスクリプトへの露出が理由で iframe へ変えた、と当事者が書いている。
  - https://developer.salesforce.com/blogs/2025/10/lightning-out-2-0-is-now-generally-available-in-winter-26 / https://developer.salesforce.com/docs/platform/lwc/guide/lightning-out-intro.html
- **Stripe Elements** [二次]: 各 Element は Stripe が配信する iframe に入力欄を描く。ページの JS は中身を読めず、イベントはメタデータ(完了・カードブランド・検証エラー)だけ。CSS が届かないので **Appearance API** で見た目を渡す。
  - https://vuestripe.com/guide/security / https://www.gravityforms.com/?p=24418 (Stripe の公式ドキュメントは今回取得していない)
- **Grafana** [一次 + 二次]: 既定では枠内表示を拒む。`[security] allow_embedding = true` で `<frame>/<iframe>/<embed>/<object>` での表示を許す。Cookie は `cookie_samesite`(既定 `lax`。`none`/`disabled`/`strict`)。別サイトへ埋めるには `cookie_samesite = none` + `cookie_secure = true`(HTTPS 必須)が要る、というのが利用者側の定番の説明。
  - https://grafana.com/docs/grafana/latest/setup-grafana/configure-security/configure-security-hardening [一次] / https://grafana.com/docs/grafana/next/visualizations/panels-visualizations/visualizations/text [一次] / https://last9.io/blog/how-to-get-grafana-iframe-embedding-right [二次]
- **Looker** [一次]: Embed SDK が iframe を作り postMessage で操作する。**署名 URL 埋め込みは第三者 Cookie の遮断を受けるので、Looker を埋め込み元のサブドメインに置くか利用者が第三者 Cookie を許す必要がある**。それを避けるのが **cookieless embed**(短命トークンをブラウザに持ち、期限前にホスト側が更新する。ホストのクライアントとサーバーに実装が要る)。
  - https://developers.looker.com/embed/embed-sdk/embed-sdk-reference / https://cloud.google.com/looker/docs/cookieless-embed
- **StackBlitz SDK** [一次]: `embedProject(elementOrId, project, embedOptions)` が要素を iframe に置き換え、VM のハンドルを Promise で返す。内部は `MessageChannel`/`postMessage` [Issue の記述]。
  - https://developer.stackblitz.com/platform/api/javascript-sdk / https://github.com/stackblitz/sdk/issues/37
- **OneDrive File Picker v8**(iframe でもポップアップでもよい型) [一次]: SDK は無い。iframe かポップアップの「窓」を作り、`{baseUrl}/_layouts/15/FilePicker.aspx` へフォームを POST。ピッカーが `initialize` を送ってきたら `event.ports[0]` を受け取り、以降は **`MessageChannel`** で `activate`、認証トークンの要求、選択結果、close のコマンドをやり取りする。設定に `messaging: {origin, channelId}` を渡す。
  - https://learn.microsoft.com/en-us/onedrive/developer/controls/file-pickers
- **YouTube IFrame Player API / Typeform / Calendly / CodeSandbox**: いずれも iframe + スクリプトの型(Typeform と Calendly は 2 節)。YouTube と CodeSandbox の一次情報は今回取得していない。

### 1.3 iframe RPC ライブラリ

| ライブラリ | 事実 | 出所 |
| --- | --- | --- |
| **Penpal** | postMessage の上に Promise ベースのメソッド呼び出し。iframe・Worker・Window に対応。現行は v7(`connect({messenger, methods})`、`WindowMessenger` に `allowedOrigins`)。リポジトリは 2026-08 に更新あり | https://github.com/Aaronius/penpal [一次] |
| **Zoid / post-robot**(PayPal) | 「別ドメインの iframe かポップアップを描き、オブジェクトや関数を含む props を渡す」。子は `window.xprops` で受け取る。React/Vue/Angular の部品として描ける。**「zoid が描くのは iframe とポップアップだけ」**。リポジトリは 2026-10 に更新あり | https://github.com/krakenjs/zoid [一次] |
| **Comlink** | 今回は名前の確認だけ。版と保守状況は確かめていない | [未取得] |

### 1.4 サイズの自動調整

| 手段 | 事実 | 出所 |
| --- | --- | --- |
| **iframe-resizer v5** | **GPL-3.0 と商用ライセンスのデュアル**。配布物のヘッダは「GPL-3.0 for non-commercial use only. For commercial use, you must purchase a license」。npm は `@iframe-resizer/parent` / `child` に分かれ、最新は **5.5.9(2026-02-06)** | https://github.com/davidjbradshaw/iframe-resizer/blob/master/LICENSE / https://cdn.jsdelivr.net/npm/@iframe-resizer/parent@latest [一次] |
| iframe-resizer v4 系の MIT 版のフォーク | 「An MIT licensed version of the original iframe-resizer library」 | https://github.com/rezonant/iframe-resizer [一次] |
| **open-iframe-resizer** | MIT。`@open-iframe-resizer/core`(README の例は v3.0.0)、`/react`、`/vue`、`/angular`(Angular 21・22)。Chrome 64+/Safari 13.1+/Firefox 69+ | https://github.com/Lemick/open-iframe-resizer [一次] |
| 自作(`ResizeObserver` + postMessage) | 中のページが `document.documentElement` の高さを監視して `{type:"resize", height}` を親へ送り、親が origin を確かめて `iframe.style.height` を変える。実例の契約: Worklio の `{ type: "resize", height }` | https://apidocs.worklio.com/docs/iframe-events-postmessage [一次(他社の実例)] |

- AGPL-3.0 の製品へ GPL-3.0 のライブラリを同梱できるかは法務の判断になる(ここでは事実だけ: v5 は GPL-3.0/商用、代替に MIT が 2 つある)。

### 1.5 テーマの受け渡し

- **URL パラメータ**: Figma(theme)、giscus(`data-theme` が iframe の URL へ渡る)。初期表示に効くが動的切替には再読み込みか postMessage が要る。
- **postMessage**: giscus は `iframe.contentWindow.postMessage({ giscus: { setConfig: { theme } } }, 'https://giscus.app')` で読み込み後に切り替える(公式の ADVANCED-USAGE.md を参照する利用者の実装多数) [二次。公式の当該ファイルは未取得]。https://d5br5.dev/blog/nextjs_blog/giscus
- **テーマ API(設定オブジェクト)**: Stripe の Appearance API、Metabase の `theme`、Cal.com の `Cal("ui", {theme, styles, cssVarsPerTheme})`。
- **`color-scheme` の継承**: MDN は「iframe では、`prefers-color-scheme` が**親要素の `color-scheme`** に基づいて決まる。別オリジンの iframe でも使える」と書く [一次]。つまり**利用者が iframe 要素へ `color-scheme: dark` を当てれば、中の `@media (prefers-color-scheme: dark)` が反応する**(中のページがメディアクエリで書いてある場合)。CSS カスタムプロパティやフォントは継承しない。
  - https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/prefers-color-scheme
  - 透過背景: 親と子の `color-scheme` が食い違うと iframe の背景が不透明になる、子の側で `<meta name="color-scheme">` と `background: transparent` を明示する、という二次情報がある。https://laplusda.com/posts/iframe-transparent-background-dark-mode [二次]

### 1.6 制約

**Cookie とストレージ**

- **Chrome の第三者 Cookie**: 2024-07-22 に廃止計画をやめ利用者の選択方式へ、**2025-04-22 に単独の選択プロンプトも出さず現行の設定を維持**と表明。2025-10-17 に Privacy Sandbox の大半の技術の終了を発表(CHIPS・FedCM・Private State Tokens は残す)。既定では第三者 Cookie は送られる。シークレットモードは既定で遮断 [二次。Privacy Sandbox ブログの本文は未取得]。
  - https://browser.dazr.eu/news/chrome-third-party-cookies-privacy-sandbox-2026 / https://adsovereign.com/blog/identity-after-privacy-sandbox
  - Privacy Sandbox の状態表 [一次]: https://developer.chrome.com/docs/privacy-sandbox/status
- **Safari(ITP)と Firefox(Total Cookie Protection)**: 別サイトの iframe の Cookie は、Safari は Storage Access を得るまで遮断、Firefox は最上位サイトごとの瓶に分割する [一次 + 二次]。Firefox は「動的状態パーティショニングが有効なとき、埋め込まれたリソースに最上位サイトごとの別のストレージバケットを与える。Storage Access API で分割されていない側を要求できる」。
  - https://developer.mozilla.org/en-US/docs/Web/Privacy/Guides/State_Partitioning / https://developer.mozilla.org/ja/docs/Web/Privacy/Guides/Storage_Access_Policy/Errors/CookiePartitionedForeign [一次] / https://testiframe.com/blog/iframe-cookies-not-working [二次]
- **ストレージの分割**: 埋め込み文脈の `localStorage`・IndexedDB・Cache API・`BroadcastChannel` は最上位サイトで分割される(Chrome・Firefox・Safari) [二次]。https://www.browser-storage.com/storage-security-encryption-privacy/storage-partitioning-and-privacy-controls
  - 帰結: **iframe の中で保存した状態は、同じサーバーを直接開いたタブとも、別の埋め込み元とも共有されない**。
- **CHIPS(`Partitioned` Cookie)**: Chrome 114、Firefox 141、Safari は 18.4 で入り 18.5 で外れ **26.2 で再導入**。2025-12 に Baseline(newly available)。`Secure` 必須、`SameSite=None` と併用、`__Host-` 接頭辞が推奨 [二次(MDN の互換データの引用)]。
  - https://flowsery.com/blog/partitioned-cookies-chips / https://centralcsp.com/en/blog/samesite-vs-csrf-tokens / https://developer.chrome.com/docs/privacy-sandbox/chips [一次]
- **Storage Access API**: 埋め込まれた文書が分割されていない自分の Cookie へのアクセスを要求する。Safari・Firefox・Chrome が対応。Safari は事前の first-party での操作が要る [一次 + 二次]。https://developer.mozilla.org/en-US/docs/Web/API/Storage_Access_API
- **Cookie を使わない逃げ道**: トークンを postMessage か URL で渡し、iframe 内はヘッダで API を呼ぶ(Looker の cookieless embed、Superset のゲストトークン、Metabase の JWT が同じ発想)。LiveView の iframe 埋め込みでも「セッションを渡さない別ソケット」を作る手順が当事者のフォーラムにある。https://elixirforum.com/t/how-to-embed-a-liveview-via-iframe/65066

**枠に入れてよいかの制御(サーバー側が出すヘッダ)**

- `X-Frame-Options: DENY | SAMEORIGIN`。`ALLOW-FROM` は廃止で、現行ブラウザはヘッダごと無視する。`<meta>` では効かない。より細かい制御は **CSP の `frame-ancestors`** [一次]。https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Frame-Options
- 利用者(埋め込み元)の側は自分の CSP の `frame-src` に配布元のオリジンを足す必要がある。

**`sandbox` と `allow`**

- `sandbox` を付けると不透明オリジンになり `localStorage`/`document.cookie` が使えない。`allow-same-origin` で元のオリジンを保つ。`allow-scripts`、`allow-popups`、`allow-forms`、`allow-storage-access-by-user-activation` などを個別に足す [一次]。https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox
- OWASP: **ホスト自身のオリジンの内容に `allow-scripts` と `allow-same-origin` を両方付けない**(中身が sandbox を外せる)。`allow-same-origin` は枠の元のオリジンを保つだけで、ホストと同一オリジンにするわけではない [一次]。https://cheatsheetseries.owasp.org/cheatsheets/Micro_Frontend_Security_Cheat_Sheet.html
- **Permissions Policy(`allow`)**: クリップボード、フルスクリーンなどは別オリジンの iframe へ明示的に委任する。**Local Network Access**: `local-network` / `loopback-network` は既定の許可リストが `'self'` で、別オリジンの iframe からローカル/ループバックへ要求するには埋め込み元が `allow="local-network; loopback-network"` と `Permissions-Policy` ヘッダで委任する。Chrome 142〜144 は `allow="local-network-access"`、145 から分割名 [一次 + 二次]。詳細は別担当。
  - https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access [一次]

**credentialless iframe / Fenced Frames**

- `<iframe credentialless>`: 中の文書は新しい一時的な文脈で読み込まれ、自オリジンの Cookie・ストレージへ届かない(最上位文書の寿命だけ持つ別の入れ物)。**Chromium だけ**(Chrome/Edge 110+)。Firefox・Safari は未対応 [一次]。
  - https://developer.mozilla.org/en-US/docs/Web/API/HTMLIFrameElement/credentialless / https://caniuse.com/wf-iframe-credentialless
- **Fenced Frames**: Chrome から**廃止・削除済み**(Privacy Sandbox の状態表)。MDN も「Deprecated / To be removed」 [一次]。UI 部品の配布手段としては成立しない。
  - https://developer.chrome.com/docs/privacy-sandbox/status / https://developer.mozilla.org/en-US/docs/Web/API/Fenced_frame_API

**mixed content(https のページに http の iframe)**

- http の iframe は https のページで遮断される。**例外は `http://localhost` と `http://127.0.0.1`**(potentially trustworthy)。Firefox 55+ は 127.0.0.1、84+ は localhost と `*.localhost`、Chrome も許す。**Safari は mixed content を一切許さない**と MDN の旧版の複製にある(現行 MDN と現行 Safari は確かめていない) [二次]。
  - https://mdn2.netlify.app/en-us/docs/web/security/mixed_content [一次の複製・版不明] / https://honestkit.github.io/guides/mixed-content-blocked-https [二次・実測の報告。Chrome で script/CSS/iframe/fetch/XHR/ws が localhost へ通った]
- `http://192.168.x.x` や `http://myhost.local` は例外に入らない。ホスト名を付けた途端に遮断される(同じ二次情報)。
- Chromium では mixed content とは別に Local Network Access の許可が要る(別担当)。

**UI・操作性**

- **モーダル/ポップオーバーが枠の外へ出られない**: top layer は文書ごと。iframe の中の `<dialog>`/popover は iframe の矩形の中にしか描けない。対処の型は (1) iframe 自体を全画面の固定配置に広げる(Cal.com・Typeform・Calendly のポップアップ型、チャットウィジェット)、(2) 親側にモーダルを描かせる postMessage の契約、(3) 別ウィンドウ(ポップアップ)。一般原理の説明 [二次]: https://blog.internalsystems.co/modal-window-iframe
- **フォーカス/キーボード**: Tab は iframe へ入り出る。親の Escape は iframe にフォーカスがあると親へ届かない(上の二次情報)。ショートカットの衝突、フォーカストラップの連携は postMessage で自作する。
- **アクセシビリティ**: `<iframe title>` が要る(MDN の credentialless の例も `title` を付けている)。WCAG の該当節は今回取得していない。
- **SEO**: iframe の中身は埋め込み元のページの内容として扱われない(一般則。今回の出所なし)。文書倉庫の UI は検索エンジン向けではないので影響は小さい。
- **性能**: Flutter の公式ドキュメントが iframe 埋め込みと DOM 直接埋め込みを比べ、iframe は「エンジン・ランタイム・ヒープを枠ごとに持つ」「通信は非同期のメッセージ」「ホストの CSS から隔離」とする(3.5 節と共通) [一次]。https://docs.flutter.dev/platform-integration/web/embedding-flutter-web

---

## 2. 埋め込みスクリプト(1 行の script タグ)

### 2.1 ローダーの型

| 型 | 例 | 設定の渡し方 | 出所 |
| --- | --- | --- | --- |
| A. `data-*` 属性つきの単一 script(スクリプトが自分のタグを読む) | **giscus**(`<script src="https://giscus.app/client.js" data-repo data-theme ... crossorigin="anonymous" async>`)、**AnythingLLM**(`data-embed-id` + `data-base-api-url`)、Calendly のインライン(`div.calendly-inline-widget[data-url]` + `widget.js`)、Typeform(`data-tf-live`/`data-tf-widget`/`data-tf-popup`…) | 属性 | https://github.com/Mintplex-Labs/anythingllm-embed [一次] / https://embed.typeform.com/next/embed.js [一次] |
| B. 非同期スニペット + **コマンドキュー**(グローバル関数が呼び出しを配列へ積み、本体の読み込み後に流す) | **Intercom**(`window.Intercom = i; i.q=[]; i.c=...` → `https://widget.intercom.io/widget/APP_ID`)、**Cal.com**(`Cal("init")`, `Cal("inline", …)`, `Cal("ui", …)`、名前空間つき)、Crisp(`window.$crisp=[]` + `CRISP_WEBSITE_ID` → `https://client.crisp.chat/l.js`) | グローバルの設定オブジェクト + キューへの push | https://developers.intercom.com/installing-intercom/web/installation [一次] / https://cal.com/help/embedding/embed-instructions.md [一次] / https://help.crisp.chat/en/article/how-can-i-embed-the-crisp-chatbox-in-an-iframe-bkfh98 [一次] |
| C. スクリプトを読み込んでから**初期化関数を呼ぶ** | **Chatwoot**(`BASE_URL + "/packs/js/sdk.js"` を読み、`window.chatwootSDK.run({websiteToken, baseUrl})`。事前に `window.chatwootSettings`)、**DocSearch**(`window.docsearch({container, appId, apiKey, indices})`)、Metabase(`defineMetabaseConfig`) | 引数のオブジェクト | https://deepwiki.com/chatwoot/chatwoot/6-website-widget-system [二次] / https://docsearch.algolia.com/docs/packages/js/getting-started [一次] |
| D. script がカスタム要素を定義する | Metabase(`embed.js` が `<metabase-dashboard>` を定義)、Salesforce Lightning Out 2.0 | HTML の属性 | 1 節 |

### 2.2 内部の描画先

| 描画先 | 例 | 得失 |
| --- | --- | --- |
| **iframe**(スクリプトは殻とリサイズとメッセージだけ) | giscus(`iframe.giscus-frame`)、Utterances、Cal.com(inline / element-click popup / floating button の 3 型、いずれも iframe)、Typeform(widget / popup / slider / sidetab / popover)、Chatwoot(`IFrameHelper.createFrame`)、Calendly、Intercom(メッセンジャー本体) | CSS/JS の衝突が無い。1 節の制約をすべて引き継ぐ |
| **Shadow DOM** | AnythingLLM の埋め込みは「iframe か shadow DOM」と書くフォークの README があるが、**本家の README では描画先を確かめられなかった** | 同一文書なので CORS が要る。フォントと継承プロパティは入ってくる |
| **素の DOM + 自前の CSS** | Algolia DocSearch(`@docsearch/css` を別に読む。`_variables.css`・`button.css`・`modal.css` に分かれ、CSS 変数で調整)、Disqus(今回未確認) | 利用者の CSS と相互に干渉する。見た目を合わせやすい |

- **DocSearch は v5 が現行**。`@docsearch/js` のルートは AI 対応(`DocSearchAI`)、キーワード検索だけは `@docsearch/js/docsearch`。CDN は `https://cdn.jsdelivr.net/npm/@docsearch/js@^5/dist/umd/docsearch.js`。**2 つの UMD を同じページで読むと `window.docsearch` を上書きし合う**と注意がある [一次]。https://docsearch.algolia.com/docs/packages/js/getting-started / http://docsearch.algolia.com/docs/migrating-from-v4
- **AnythingLLM**(ローカル実行のサーバー + 埋め込みの先行例) [一次]: `<script data-embed-id="…" data-base-api-url="http://localhost:3001/api/embed" src="http://localhost:3000/embed/anythingllm-chat-widget.min.js">`。**スクリプトも API も利用者が動かしているインスタンスから取る**。チャットの一覧は訪問者のブラウザに保存(端末をまたがない)。`yarn build` で自分用にビルドして好きな場所へ置ける。https://github.com/Mintplex-Labs/anythingllm-embed
- **Cal.com**: `Cal("ui", {theme, styles:{branding:{brandColor}}, hideEventTypeDetails, layout})`、`cssVarsPerTheme`、`data-cal-link` 属性でクリック時ポップアップ、`preload`、モーダルを閉じる命令 [一次 + 二次]。https://cal.com/help/embedding/embed-instructions.md / https://www.usecarly.com/blog/how-to-embed-booking-widget
- **Typeform**: `createWidget/createPopup/createSlider/createSidetab/createPopover('<form-id>', options)`。モーダル型は open/close/toggle/refresh/unmount の関数を返す。npm(`@typeform/embed`)と CDN の両方。OSS [一次]。https://www.npmjs.com/package/@typeform/embed / https://www.typeform.com/developers/embed.md
- **Plausible**: 解析用で UI を描かない。UI 部品の配布の例にはならない(今回は取得していない)。

### 2.3 利用者側の CSP・SRI・版の固定

- 利用者の CSP: `script-src` にスクリプトの配布元、iframe 型なら `frame-src`、DOM 型なら `connect-src`(API)、`style-src`、`img-src`、`font-src` を足す。ローダーが子スクリプトを動的に足すなら **nonce + `'strict-dynamic'`** が要る [二次 + 一次(MDN)]。
  - https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/script-src / https://frameworks.securityalliance.org/front-end-web-app/third-party-script-security
- **SRI**: 中身が変わらない版つき URL にだけ付けられる。jsDelivr は `@latest` の配布物に「Do NOT use SRI with dynamically generated files!」と注記する [一次]。https://cdn.jsdelivr.net/npm/@iframe-resizer/parent@latest
- 版の固定: `@5`(メジャー固定)、`@5.5.9`(完全固定)、`@latest`(追随)。htmx は「版なしの CDN URL を使う利用者を強制的に上げないため、4.0 を npm の `latest` にしない」と明言しており、**版なし URL を配ると配布側の破壊的変更が難しくなる**ことの当事者の記述になる [一次]。https://four.htmx.org/announcements/2026-08-28-htmx-4.0.0-is-released
- **このプロダクトに固有の型**: スクリプトを公開 CDN でなく**利用者自身のサーバー(`http://localhost:8787/embed.js`)から配る**と、サーバーと UI の版が必ず一致する(AnythingLLM、Chatwoot、Metabase のセルフホストが同じ型)。代わりに SRI は付けにくく、https のページからは mixed content / LNA の対象になる。

---

## 3. マイクロフロントエンド

### 3.1 一覧

| 方式 | 現状(2026-12) | 利用者の組み込み方 | 隔離 | 出所 |
| --- | --- | --- | --- | --- |
| **Module Federation 2.0**(`@module-federation/enhanced`) | ランタイムがバンドラから独立した SDK になり、`mf-manifest.json`、ランタイムプラグイン、型の共有、プリロードを持つ。webpack 5 と Rspack は同じ設定。二次情報で 2.9.3(2026-11-03) | ホストのビルドにプラグインを入れるか、`@module-federation/enhanced/runtime` の `init({remotes:[{entry:'…/mf-manifest.json'}]})` + `loadRemote()` | **無し**(同じ `window`、同じ CSS) | https://module-federation.io/blog/announcement.html [一次] / https://www.npmjs.com/@module-federation/enhanced [一次] / https://juejin.cn/post/7707249225727033371 [二次] |
| **@module-federation/vite** | **Vite/VoidZero が公式に推奨**(Rolldown への組み込みはやめた)。Vite 5〜7(Rollup)と Vite 8(Rolldown)を 1 つの API で対応 | 同上 | 無し | https://x.com/voidzerodev/status/2043686617651491026 [一次] / https://www.youtube.com/watch?v=4KNs_A4uyLw [一次(講演)] |
| **Native Federation**(`@softarc/native-federation`、`@angular-architects/native-federation`) | ES Modules + import maps。Core がビルド時に `remoteEntry.json` と import map を出す。**元の Runtime は end-of-life、Orchestrator が後継**(v4 のドキュメント)。Angular のアダプタは SSR・Incremental Hydration・i18n に対応 | ホストが remote の `remoteEntry.json` を読み import map を組む | 無し | https://native-federation.com/docs/v4/architecture / https://npmx.dev/package/@angular-architects/native-federation [一次] |
| **single-spa parcels** | parcel はライフサイクル(bootstrap/mount/unmount)を持つオブジェクト。`singleSpa.mountRootParcel(parcelConfig, {domElement, ...props})` で**作ったフレームワークを問わず**載せられる | ホストに single-spa が要る | 無し | https://single-spa.js.org/docs/parcels-overview / https://single-spa.js.org/blog/2018/06/19/single-spa-parcels-explained [一次] |
| **import maps** | 単一の import map は Safari 16.4 以降で全主要ブラウザ。`integrity` キーは Chrome 127 / Firefox 138 / Safari 18.4。**複数の import map** は Chrome 133、Safari 18.4、**Firefox 162(2026-12-08)**で Baseline newly available。Worker には効かない | 利用者が `<script type="importmap">` に配布元の URL を書く | 無し | https://web-platform-dx.github.io/web-features-explorer/features/import-maps-multiple [一次] / https://caniuse.com/wf-import-maps-multiple |
| **ESM を CDN から直接 import** | esm.sh: `?standalone` で peerDependencies 以外を 1 ファイルへ束ねる、`?deps=react@X` で共有依存の版を合わせる、`?bundle=false`、`?raw`。束ねると副作用や `import.meta.url` の意味が壊れる場合がある、と当事者が書く | `import … from "https://esm.sh/pkg@x"` | 無し | https://esm.sh [一次] |
| **qiankun 3** | 3.0 でストリーミングの HTML ローダー、ネイティブ ESM のサンドボックス(Proxy 膜 + 動的 import map)、CSS `@scope` での様式隔離(2.x の Shadow DOM と正規表現の書き換えを置換)。3.1 で `cspNonce` | ホストに qiankun | Proxy の JS サンドボックス + `@scope` | https://github.com/umijs/qiankun/releases [一次] |
| **wujie(無界)** | 子アプリの **JS はホストと同一オリジンの iframe の中で実行**し、**DOM はホスト側の Web Component(shadow DOM)へ描く**。iframe の `document` の問い合わせ系を Web Component へ代理する。通信は props / `window.parent` / EventBus | ホストに wujie の部品 | iframe(JS)+ shadow DOM(CSS) | https://wujie-micro.github.io/doc/guide [一次] |
| **micro-app**(京東) | CustomElement + 自前の ShadowDOM 風の隔離で、微アプリを「類 WebComponent」にする | 同上 | Proxy サンドボックス | https://www.shymean.com/article/%E5%88%9D%E8%AF%86%E5%BE%AE%E5%89%8D%E7%AB%AF [二次。公式は未取得] |
| **Web Fragments**(Cloudflare 発) | 「reframing」: 断片の JS を**同一オリジンの隠し iframe** の文脈で走らせ、`document`/`location`/`history` を差し替えて DOM 操作をホスト文書の shadow DOM へ向ける。初回応答へサーバー側で差し込める(ゲートウェイのミドルウェアが要る) | シェルに `web-fragments` を入れ、ゲートウェイで経路を振る | 別の JS 文脈 + shadow DOM | https://github.com/web-fragments/web-fragments / https://web-fragments.dev/documentation/reframing [一次] |
| **Piral** | シェル(Piral instance)+ pilet(機能モジュール)+ feed service(どの pilet を読むかを返す HTTP)。pilet 同士は直接依存せず、拡張スロットとイベントで間接に繋ぐ | 利用者が Piral のシェルを採る前提 | 無し | https://docs.piral.io/getting-started/introduction [一次] |
| **Luigi**(SAP) | iframe(と Web Component)で微フロントエンドを載せる管理 UI の枠組み | 利用者が Luigi のシェルを採る前提 | iframe | https://niteco.com/articles/designing-a-powerful-micro-frontends-architecture [二次。公式は未取得] |
| **Podium** | podlet(断片を返す HTTP サービス。`manifest.json` を公開)を layout サーバーが実行時に取得して 1 ページへ合成する。Node.js の `@podium/podlet`・`@podium/layout` | 利用者の**サーバー**が layout になる | 無し(サーバー合成) | https://podium-lib.io/docs [一次] |
| **Astro server islands** | `server:defer` を付けた `.astro` 部品だけ。ビルド時に小さなスクリプトへ置き換わり、実行時に専用エンドポイントを GET(props は暗号化してクエリへ)して HTML を差し込む。**同じ Astro アプリの中の仕組み** | 第三者のページへ配る手段ではない | — | https://docs.astro.build/zh-cn/guides/server-islands [一次] / https://dev.to/nickytonline/set-sail-for-server-islands-how-they-work-and-when-to-use-them-1p76 [二次] |
| **ESI / SSI のエッジ合成** | h-include の README が「可能なら ESI を使う。ESI が使えないサイトでは h-include」と組み合わせを表にしている | 利用者のリバースプロキシ/CDN が合成 | 無し | https://www.github.com/gustafnk/h-include [一次] |

### 3.2 shared(singleton・版の要求)の実際の挙動

- `singleton: true` は共有依存を 1 回だけ読む。**版が食い違うと高い方の版を読み、低い側へ警告を出す**。`requiredVersion` を満たさない場合は**コンソールへ警告し、共有依存のうち最小の版を使う**。片方が `requiredVersion`、他方が `singleton` のときは `requiredVersion` 側の依存が読まれる [一次]。https://www.npmjs.com/@module-federation/enhanced
- つまり**失敗でなく警告で進む**。React のフックのエラーなどは実行時に初めて出る。

### 3.3 第三者(別組織)へ部品を配る用途での適否 — 当事者の記述

- **OWASP Micro Frontend Security Cheat Sheet** [一次]: 「ホストへ読み込むリモートの JavaScript(Module Federation を含む)は、**ホストのページの権限を持つものとして信頼する**。配信元のオリジンが違っても実行されるコードは隔離されない」「ホストのページ内の Web Components は同じアプリの一部として扱う。Shadow DOM とスコープ付きスタイルはスクリプトを隔離しない」「信頼の水準が違う機能(パートナーのウィジェットなど)は**専用オリジンの iframe** に入れ、sandbox で必要な権限だけ与える」「**リモートを公開できる権限は、ホストの実行中のアプリを変えられる権限**として扱う」。
  - https://cheatsheetseries.owasp.org/cheatsheets/Micro_Frontend_Security_Cheat_Sheet.html
- **Shopify remote-dom(旧 remote-ui)の Issue での保守者の説明** [一次]: remote-ui の方式は微フロントエンドに「描ける部品・描く場所・使える API」を完全に制御できるが、これは信頼できないコード向け。**すべてのコードを信頼でき、グローバル変数の衝突を気にしないなら Module Federation で問題ない**。
  - https://github.com/Shopify/remote-dom/issues/245
- **Piral** [一次]: 「分散したチームが開発する中〜大規模アプリの土台」と自己規定(同一組織内の分業が前提)。https://github.com/smapiot/piral
- **Web Fragments** [一次]: 「大きな単一フロントエンドを、独立に開発・リリースできる小さなアプリへ分ける」「段階的な移行」が目的と書く(同一組織)。https://web-fragments.dev/architecture/rationale
- **Backstage**(同じ基盤を採る別組織がプラグインを配る例) [一次]: 新フロントエンドシステムの動的プラグインを Module Federation のリモートとして読む `@backstage/frontend-dynamic-feature-loader` がある。ただし「新フロントエンドシステムは alpha で、本番利用はまだ勧めない」と API ドキュメントに注記。**ホスト(Backstage)が共通で、共有依存の版をホストが決める**から成り立つ型。
  - https://backstage.io/docs/frontend-system/building-apps/module-federation / https://backstage.io/api/stable/modules/_backstage_frontend-dynamic-feature-loader.html
- まとめ(事実の整理であって推奨ではない): 微フロントエンドの各方式は**ホスト側が枠組みを採ること**(MF のランタイム、single-spa、Piral、wujie…)を前提にし、当事者の説明は同一組織内の分業に向いている。利用者のスタックが不明な配布では、共有依存(React の版など)を合わせる相手が居ない。

---

## 4. サーバー駆動の UI / HTML over the wire

| 方式 | 別オリジンからフラグメントを取れるか | 事実 | 出所 |
| --- | --- | --- | --- |
| **htmx 2.x**(npm の `latest`。2.0.11 と二次情報) | 既定では不可。`htmx.config.selfRequestsOnly` の既定が `true` で、他オリジンへは送らない。`false` にしたうえで `htmx:validateUrl` で許可オリジンを絞る。さらに `HX-Request`・`HX-Current-URL` などの独自ヘッダが**プリフライトを起こす**ので、サーバーが `Access-Control-Allow-Headers` で許すか、`htmx:configRequest` でヘッダを落とす | — | https://formsubmit.app/guides/htmx-contact-form [二次] / https://formkove.com/docs/htmx-forms [二次] / https://stackoverflow.com/questions/69456875 [二次] |
| **htmx 4.0**(**2026-08-28 リリース**。npm では `next`、2027 年初頭まで `latest` は 2.x。2.x は無期限サポート) | `htmx.config.mode` の既定が `"same-origin"`(fetch の mode)。`"cors"` へは**グローバル設定か `<meta name="htmx-config">` でだけ**変えられ、要素ごとの `hx-config` では広げられない(注入されたマークアップが範囲を広げるのを防ぐ)。CORS を使うなら CSP の `connect-src` と組み合わせよ、と公式が書く | 通信が XHR から `fetch()` へ。属性の継承が明示式に。イベント名の整理 | https://four.htmx.org/announcements/2026-08-28-htmx-4.0.0-is-released / https://four.htmx.org/reference/config/htmx-config-mode / https://four.htmx.org/htmx-4 [一次] |
| **Hotwire Turbo Frames** | Turbo Drive は同一オリジンだけを扱う。`<turbo-frame>` の別サイト利用は Issue #574 で要望され、DHH が「CORS の制限に当たっている。手で制御する必要がある」と回答 | — | https://github.com/hotwired/turbo/issues/574 / https://github.com/hotwired/turbo/issues/401 [一次] |
| **Datastar** | サーバーが SSE(`text/event-stream`)で HTML の断片とシグナル(クライアント状態)の更新を流す。1 応答で複数箇所を差し替える。別オリジンの扱いは確かめていない | — | https://hackage.haskell.org/package/datastar-hs-0.1.0.2/docs/Hypermedia-Datastar.html [一次(SDK の文書)] / https://rogerstringer.com/blog/why-im-migrating-from-htmx-alpine-to-datastar [二次] |
| **Unpoly / Alpine AJAX** | 今回は確かめていない | — | [未取得] |
| **`<include-fragment>`**(GitHub、MIT) | `src` の URL を fetch し、応答の HTML で要素自身を置き換えるカスタム要素。`loadstart/load/error/loadend`、`include-fragment-replace`(取り消し可) | サーバーは断片を返す。プロキシが間に合えばサーバー側で置き換え、間に合わなければタグのまま届ける使い方も README にある。別オリジンの CORS の記述は確かめていない | https://github.com/github/include-fragment-element [一次] |
| **h-include** | Custom Elements V1 での宣言的なクライアント側インクルード(hinclude.js が元)。`h-include-lazy`、`h-import`。ESI との併用表 | — | https://gustafnk.github.io/h-include [一次] |
| **Hono の JSX + htmx** | Hono 公式の例に htmx があり、`typed-htmx` で `hono/jsx` の型へ htmx 属性を足す。`c.html(<Component/>)` で断片を返す | このプロダクトのサーバー(Hono)で断片を返すこと自体は素直にできる | https://hono.dev/examples/htmx / https://hono.dev/docs/guides/jsx [一次] |
| **Phoenix LiveView** | 標準ではできない。(a) iframe で埋める: `X-Frame-Options` を消し `frame-ancestors` を出し、**セッションを使わない別ソケット**を作る手順がフォーラムにある。(b) Doofinder の **LiveViewPortal**(PoC): 第三者のページへ Shadow DOM で LiveView を載せ、`fetch`(credentials 付き)で取得してソケットを繋ぐ。サーバーが当該オリジンを CORS で許す必要がある。(c) 別の当事者は iframe 方式を「決定打は第三者 Cookie」として断念し Phoenix Channels でウィジェットを自作 | — | https://elixirforum.com/t/how-to-embed-a-liveview-via-iframe/65066 / https://tech.doofinder.com/posts/live-view-portal / https://zarar.dev/building-embeddable-widgets-with-phoenix-channels [一次(当事者)] |
| **Laravel Livewire** | 今回は確かめていない | — | [未取得] |

### 4.1 別オリジンのサーバーが第三者のページへ HTML を差し込む方式の得失

- **信頼境界**: 取得した HTML は利用者のページのオリジンで解釈される。`<script>`、`on*` 属性、`hx-*` 属性が利用者のページの権限で動く。htmx は `allowEval`(既定 true)、`allowScriptTags`(既定 true)を持ち、締める設定がある [二次]。https://deepwiki.com/bigskysoftware/htmx/9-security-considerations
  - サーバーが返す断片に**倉庫の中のファイル名・検索のスニペットなど利用者由来の文字列**が入るので、サーバー側のエスケープ漏れが利用者のアプリの XSS になる(JSON API + 利用者側の描画なら、エスケープは利用者のフレームワークが担う)。
- **CORS**: htmx の独自ヘッダはプリフライトを起こす。資格情報つきなら `Access-Control-Allow-Origin` にワイルドカードは使えない(一般則)。
- **様式**: 断片は利用者のページの CSS をそのまま受ける。配布側がクラス名を決めるなら 7 節の「CSS だけ配る」と同じ契約になる。
- **利用者の負担**: 利用者のページに htmx(か同等のランタイム)を入れさせる。React/Vue の仮想 DOM の管理下へ外から HTML を差すと再描画で消える(一般則。今回の出所なし)。
- **版**: htmx 2 と 4 で属性の継承・イベント名・設定名が違う。断片の中の `hx-*` 属性は**利用者のページに居る htmx の版**で解釈される。

---

## 5. WebAssembly

### 5.1 Wasm Component Model は UI 部品の配布手段か

- **WASI 0.3.0 は 2026-06-11 に WASI Subgroup の投票で批准**。Component Model の async(`stream<T>`・`future<T>`・`async func`)へ載せ替え、`wasi:io` は消えた。0.3.1 の追加は 2026-08-06。Wasmtime 46 が既定で有効、jco も WASI 0.3 全体に対応 [一次]。
  - http://bytecodealliance.org/articles/WASI-0.3 / https://github.com/bytecodealliance/wasi.dev/blob/main/docs/releases/wasi-p3.md / https://github.com/bytecodealliance/wasi.dev/blob/main/docs/releases/index.md
- **ブラウザはコンポーネントをネイティブには読めない**。ブラウザが読むのは core wasm モジュールで、コンポーネントは `jco transpile` で core wasm + ES モジュールの包みへ変換する。Component Model 1.0 は未確定 [二次(2026-09 時点の整理)]。https://bougiel.github.io/2026/09/28/wasm-component-model-and-wasi-03 / https://hcatree.com/en/blog/wasm-2026
- WIT の世界に DOM や UI の標準インタフェースは無い(今回の調査範囲で UI 部品を Component として配る製品は見つからなかった)。**現状は「ロジックの配布形式」であり、UI 部品の配布形式ではない**。

### 5.2 UI を Wasm で描く枠組み

| 枠組み | 既存ページへの埋め込み | 事実 | 出所 |
| --- | --- | --- | --- |
| **Blazor** | **カスタム要素として登録できる**: `builder.RootComponents.RegisterCustomElement<Counter>("my-counter")`(`Microsoft.AspNetCore.Components.CustomElements`)。.NET 6 RC1 で実験的に入り、.NET 7 以降は Blazor WebAssembly と Blazor Server の両方。引数はプリミティブか JSON 化できる値。Child Content とテンプレートは不可(2022 年の解説)。発行物は `_framework`(Wasm と .NET ランタイム)+ `_content` | .NET ランタイムを読み込む。サイズの現行値は確かめていない | https://devblogs.microsoft.com/aspnet/asp-net-core-updates-in-net-6-rc-1 [一次] / https://zenn.dev/microsoft/articles/blazor-customtag [準一次] / https://dvoituron.com/2022/12/22/blazor-custom-elements-react [二次] |
| **Flutter Web** | 3 つの型: 全画面(iframe 埋め込みを含む)、**embedded mode / multi-view**(`multiViewEnabled`、ホストが `addView` で任意個の要素へ描画)、単一の `hostElement`。公式が iframe と DOM 直接埋め込みを比較し、iframe を「第三者のウィジェット、信頼できない内容、隔離した微フロントエンド、差し込むだけの埋め込み」に、DOM 直接を「既存 Web アプリ内の部品、緊密な連携」に向くとする | canvas への描画 | https://docs.flutter.dev/platform-integration/web/embedding-flutter-web [一次] |
| **Qt for WebAssembly** | `qtLoad({ qt: { containerElements: [el], onLoaded, onExit } })`。**コンテナ要素の配列がページとの主な接点**で、アプリからは QScreen に見える(Qt 6.12 の文書) | Emscripten | https://doc.qt.io/qt/wasm.html [一次] |
| **Compose Multiplatform for Web** | Kotlin/Wasm(WasmGC)。`ComposeViewport(viewportContainerId = "composeRoot")` でコンテナへ載せ、Skiko が canvas へ描く | 版と安定度は確かめていない | https://alimansour.dev/compose-multiplatform-on-the-web-with-kotlin-wasm-architecture-and-trade-offs [二次] |
| **Yew / Leptos / Dioxus** | 今回は確かめていない | — | [未取得] |

- canvas へ描く型(Flutter、Compose、Qt)は利用者の CSS・デザイントークンを受けない。DOM へ描く型(Blazor、Leptos など)は受ける。

### 5.3 「ロジックを Wasm で配り UI は JS」の型(比喩と実態の区別)

| 製品 | Wasm の中身 | UI | 出所 |
| --- | --- | --- | --- |
| **EmbedPDF** | PDFium のフォークを Wasm にし **Web Worker** で実行(`@embedpdf/engines` 相当の「EmbedPDF Engine」) | **JS**。`@embedpdf/core` + React/Vue/Svelte/Preact/vanilla のアダプタ。既製ビューア(`@embedpdf/snippet`。script 1 つ)とヘッドレスの 2 経路。v2 は MIT、**v3(2026-11)は Apache-2.0**(二次情報) | https://www.embedpdf.com / https://www.embedpdf.com/docs/react [一次] / https://apryse.com/blog/free-javascript-pdf-viewers-compared [二次] |
| MuPDF.js | MuPDF の C エンジンを Wasm(`mupdf`)。AGPL-3.0 か商用。ビューアの UI は付かない | 利用者が書く | 同上の二次情報 |
| PDF.js | 純 JS(Wasm ではない) | JS | 同上 |
| Nutrient Web SDK | 今回は構成を確かめていない | — | [未取得] |
| Figma、SQLite Wasm、ffmpeg.wasm | 今回は確かめていない(一般には、描画エンジン・DB・コーデックが Wasm、UI が JS/DOM という型として知られる) | — | [未取得] |

- 区別: **「Wasm で UI 部品を配っている」製品は、Wasm を計算エンジン(PDF の解析・描画、DB、動画)に使い、UI は JS の部品として配っている**。UI ごと Wasm にするのは Flutter/Blazor/Qt/Compose のアプリ枠組みで、他人のページへ配る部品としての実例は今回見つからなかった。

---

## 6. 過去の方式で、いま生きているもの

| 方式 | 現状(2026-12) | 現在の実装の型 | 出所 |
| --- | --- | --- | --- |
| **Liferay**(ポートレットの後継) | **クライアント拡張**が現行の手段。フロントエンドのクライアント拡張に **custom element** 型があり、`client-extension.yaml` に `htmlElementName`・`urls`(JS)・`cssURLs`・`useESM` を書くと、Liferay が `<script>`/`<link>` を差し込みウィジェットとして載せる。**リモートアプリ**の型は ZIP にメタデータだけを入れ、URL で外部のコードを指す。「どの技術で作っても、どう包んでもよい」 | カスタム要素 + リモートの JS | https://learn.liferay.com/w/dxp/development/customizing-liferays-look-and-feel/micro-frontends / https://learn.liferay.com/course/using-custom-elements-as-remote-applications [一次] |
| JSR 168/286/362、WSRP | 今回は現状を確かめていない | — | [未取得] |
| **SharePoint Web Parts(SPFx)** | SPFx は現役。**ドメイン分離 Web パーツ(解ごとの専用ドメインの iframe で動かす型)は 2026-04-02 に全テナントで廃止**(新規テナントは 2025-04-02)。通常の Web パーツ(ページへ直接読み込む)へ移す | ホストのページ内の JS(iframe の型が消えた) | https://learn.microsoft.com/en-us/sharepoint/dev/spfx/web-parts/isolated-web-parts [一次] |
| **Atlassian Connect** | 終息へ。2025-09-17 から新規の Connect アプリを Marketplace へ載せられない。2026-03-31 以降は Connect の更新を配れない。**サポート終了は 2027-01-31**(当初の「2026 年末」から変更)。退役の通知は 2027 年の中〜後半が目標 | iframe + Atlassian の JS API | https://www.atlassian.com/blog/add-ons/connect-retirement / https://www.atlassian.com/blog/developer/announcing-connect-end-of-support-timeline-and-next-steps [一次] |
| **Atlassian Forge** | 後継。**UI Kit**(Atlassian の部品だけで組む)と **Custom UI**(自前の HTML/CSS/JS を iframe で動かし `@forge/bridge` で製品と通信) | ホストが用意した iframe | https://c9group.dev/zh/articles/atlassian-connect-end-of-support-forge-migration [二次] |
| **Salesforce Lightning Out 2.0** | 2025-10 に GA。1.2 節のとおりカスタム要素 + iframe + closed shadow DOM | ハイブリッド | 1.2 節 |
| Salesforce Canvas | 今回は確かめていない | — | [未取得] |
| **Backstage のプラグイン** | 3.3 節。npm パッケージとしてホストのビルドへ入れるのが基本。動的読み込みは Module Federation(alpha) | 同一ビルド/MF | 3.3 節 |
| **Grafana のプラグイン** | 今回は仕組みを確かめていない(テキストパネルの iframe の制限だけ確認) | — | [未取得] |
| **VS Code Webview** | 現役。拡張のプロセスから隔離され、**通信はすべてメッセージ**(`webview.postMessage` と `acquireVsCodeApi().postMessage`)。ローカルの資源は `asWebviewUri` と `localResourceRoots`、CSP は `cspSource` と nonce | ホストが用意した iframe 相当 | https://vscode-api.netlify.app/interfaces/vscode.webview [一次の複製] |
| **oEmbed** | 現役。WordPress は 4.4 から oEmbed の discovery を全利用者に有効化。**許可リストのプロバイダ**(YouTube、Vimeo、Bluesky 6.6.0、Canva 6.8.0 など)は iframe・JS・任意の HTML を埋められ、**リスト外は link/blockquote/iframe だけに絞り、sandbox を付ける** | URL → HTML(多くは iframe)の発見プロトコル。UI の実体は iframe | https://developer.wordpress.org/reference/hooks/oembed_providers / https://developer.wordpress.org/advanced-administration/wordpress/oembed [一次] |
| **`<portal>` 要素** | 標準にならず、Chromium からコードごと削除(二次情報)。Chromium の origin trial の文書は残る | 終息 | https://mitmario.dev/docs/html/portal [二次] / http://www.chromium.org/blink/origin-trials/portals [一次] |
| Fenced Frames | 1.6 節。削除済み | 終息 | 1.6 節 |
| OpenSocial ガジェット、Google Gadgets、Web Intents、Java アプレット、Flash、ActiveX | 終息したものとして知られるが、今回は一次情報を取得していない | — | [未取得] |
| AMP コンポーネント | 今回は確かめていない | — | [未取得] |

- 読み取れる流れ(事実の並び): **ホストが iframe を用意して中へ第三者の UI を入れる型**(Forge Custom UI、VS Code Webview、Lightning Out 2.0、MCP Apps)が現役で、**第三者のコードをホストのページへ直接入れる型**は「同じ基盤・同じ共有依存を前提にできる場合」(SPFx、Backstage、Liferay のカスタム要素)に限られる。SPFx だけは iframe の型を廃止した。

---

## 7. ほかに有る方式

### 7.1 MCP Apps / MCP-UI(このプロダクトは MCP サーバーを持つ)

- **位置づけ** [一次]: SEP-1865「MCP Apps: Interactive User Interfaces for MCP」。MCP の**拡張**(コア仕様ではない。識別子 `io.modelcontextprotocol/ui`)。サーバーが `ui://` スキームの UI リソースを**事前に宣言**し、ツールがメタデータ(`_meta.ui.resourceUri`)でそれを指す。ホストが**サンドボックス化した iframe** に描き、UI とホストは **MCP の JSON-RPC を postMessage で**やり取りする。最初の内容型は HTML(`text/html;profile=mcp-app`)。
  - https://modelcontextprotocol.io/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp.md
- **時期** [二次]: 安定版の仕様は 2026-01-26(`@modelcontextprotocol/ext-apps` v1.0.0 と同時)。2026-07-28 の MCP 仕様が拡張の枠組みを正式化した。MCP-UI(コミュニティ)と OpenAI Apps SDK の設計を合流させたもの、という説明。Apps SDK は同じ構造(sandbox iframe + JSON-RPC 橋)の上にあり、`_meta.ui.resourceUri`(別名 `_meta['openai/outputTemplate']`)を読み、`window.openai.requestCheckout()` など独自の拡張を持つ。
  - https://agenticweb.wiki/protocols/mcp-apps / https://stacktr.ee/blog/mcp-apps-html-ui / https://mcp.directory/blog/mcp-apps-standard-vs-openai-apps-sdk-2026
- **対応ホスト** [一次]: 公式ドキュメントは Claude、Claude Desktop、VS Code GitHub Copilot、Microsoft 365 Copilot、Goose、Postman、MCPJam、Archestra.AI を挙げる。拡張のサイトは ChatGPT、mcp-use、Alpic Playground も挙げる。
  - https://modelcontextprotocol.io/extensions/apps/overview / https://apps.extensions.modelcontextprotocol.io/api
- **SDK** [一次]: `@modelcontextprotocol/ext-apps`(View 側。`App`、`PostMessageTransport`)、`/react`(`useApp`、`useHostStyles`)、`/server`(`registerAppTool`、`registerAppResource`)、**`/app-bridge`(自分のチャットクライアントへ View を埋めるホスト側)**。ホストを作る側は `@mcp-ui/client`(React 部品)か AppBridge を使う。
- **安全上の既定** [二次]: View の CSP は既定で拒否(`connect-src` none)。外部 API や資源は `ui.csp`(`connectDomains`/`resourceDomains`/`frameDomains`/`baseUriDomains`)で宣言する。Vite + `vite-plugin-singlefile` で単一 HTML にまとめるのが定番。https://mcp.so/ja/blog/mcp-apps-guide
- **UI 部品の配布手段として成立するか**:
  - 成立する場面: **MCP ホスト(チャットクライアント、IDE)の中**へファイル一覧・検索結果・版の履歴の UI を出す。既にある MCP サーバーへ UI リソースとツールのメタデータを足すだけで、ホストの数だけ届く。データの取得は View → ホスト → MCP サーバーのツール呼び出しで済み、**別オリジンの HTTP 接続(CORS・LNA)を View が持たなくてよい**。
  - 成立しない場面: 利用者の**普通の Web アプリ**へ埋める用途。利用者のアプリが MCP ホスト(AppBridge)を実装しない限り描けない。逆に言うと、`app-bridge` を使えば利用者のアプリが「MCP Apps のホスト」になる経路は公式に用意されている(その場合の実体は 1 節の iframe + postMessage と同じ)。
  - 兼用の可能性: View は単一の HTML なので、同じ HTML を「MCP Apps の View」と「素の iframe 埋め込み」の両方で使えるかは、橋(JSON-RPC over postMessage)を素の埋め込みでも話すかどうかで決まる(実測の節へ)。

### 7.2 別オリジン問題そのものを消す型

| 方式 | 中身 | 得失 | 出所 |
| --- | --- | --- | --- |
| **リバースプロキシで同一オリジンのパス配下へ載せる** | 利用者のアプリのオリジンに `/filetto/` を生やし、プロキシがサーバーへ転送する。UI も API も同一オリジン | CORS・mixed content・LNA・第三者 Cookie・ストレージ分割がすべて消える。サーバーが**サブパス配下で動ける**こと(ベースパスの設定、資産の相対 URL)が要る。Grafana の `root_url`/`serve_from_sub_path` と同種の設定が要る。利用者のアプリと同じオリジンになるので、サーバーの XSS が利用者のアプリへ波及する | Next.js の multi-zones が同じ発想(別アプリを同一ドメインの経路で合成): https://jsmanifest.com/nextjs-turbopack-module-federation-2026 [二次] |
| **BFF(利用者のバックエンドが API を中継)** | ブラウザは利用者のバックエンドだけを呼び、バックエンドがサーバーの REST を呼ぶ。UI は npm の部品 | 同上の制約が消える。認証を利用者の仕組みへ寄せられる。htmx の当事者向け解説も「自分のルートへ `hx-post` して転送する」を挙げる | https://formsubmit.app/guides/htmx-contact-form [二次] |
| サーバー側の合成(Podium、ESI/SSI) | 利用者の**サーバー**が断片を取りに行く | ブラウザから見て同一オリジン。断片の対話部分には結局クライアントの JS が要る | 3.1 節 |

### 7.3 別ウィンドウ・遷移の型

| 方式 | 例 | 成立性 | 出所 |
| --- | --- | --- | --- |
| **ポップアップ + postMessage / MessageChannel で結果を返す**(ピッカー型) | OneDrive File Picker v8(1.2 節)、Google Picker(今回未確認)、OAuth のポップアップ、Zoid のポップアップ文脈 | **「ファイルを選んで結果を返す」用途に合う**。ポップアップは最上位の文脈なので、第三者 Cookie・ストレージ分割・枠内表示の拒否・モーダルの制約を受けない。ポップアップブロック(利用者の操作起点が要る)、モバイルでの扱いが制約 | https://learn.microsoft.com/en-us/onedrive/developer/controls/file-pickers [一次] |
| **リンクで飛ばす(ディープリンク / ホスト型ページ)** | Stripe の hosted Checkout(「別ドメインそのもの」)、Auth0 Universal Login(今回未確認) | 組み込みの工数はゼロ。UI のカスタマイズはサーバー側のテーマ設定だけ。戻り先 URL の契約が要る | https://vuestripe.com/guide/security [二次] |
| **Document Picture-in-Picture** | 任意の HTML を常に手前の小窓に出す。Chrome/Edge 130、**Firefox 151(2026-05-19)**、Safari は未対応(否定的な立場)、モバイルは未対応 | 小窓は開いたページと同一オリジンの文書。配布の手段ではなく表示の場所。主要ブラウザが揃っていない | https://web-platform-dx.github.io/web-features-explorer/features/document-picture-in-picture [一次] |
| **ブラウザ拡張**(content script で差し込む / サイドパネル) | `chrome.sidePanel` は拡張のページをブラウザのサイドパネルに出す。ホストのページの CSS/JS から隔離され、タブをまたいで開いたまま。content script で差す型はホストの DOM を共有し CSS が衝突しやすい | 利用者のアプリへ「組み込む」手段ではなく、利用者のブラウザへ入れる手段。拡張のページからの localhost への接続は権限の宣言で扱える(詳細は確かめていない) | https://developer.chrome.com/docs/extensions/reference/api/sidePanel [一次] / https://extensionbooster.net/blog/chrome-side-panel-api-manifest-v3-build-sidebar-extension-guide [二次] |
| ブックマークレット | ページの CSP に阻まれる(一般則。今回の出所なし) | 配布手段としては成立しにくい | [未取得] |
| Electron / Tauri の WebView | デスクトップアプリの中に Web の UI を出す。今回は確かめていない | Web アプリへの組み込みではない | [未取得] |
| **Isolated Web Apps / Signed Web Bundles** | 2026-09 時点で **ChromeOS だけ**(企業管理端末と一部のパートナー)。Windows の企業管理 Chrome への展開は Chrome 161 を目標に延期 | 成立しない(対応環境が無い) | https://progressivewebapps.com/platforms/isolated-web-apps [二次] |
| `<embed>` / `<object>` | Grafana の `allow_embedding` の説明が `<frame>/<iframe>/<embed>/<object>` を同列に扱う。HTML 文書を入れる用途では iframe と同じ入れ子の文脈で、iframe より機能(`sandbox`、`allow`)が少ない(後半は今回の出所なし) | iframe の下位互換 | https://community.grafana.com/t/public-dashboard-grafana-in-external-link-without-login-tutorial/59221 |
| View Transitions | 遷移の演出の API。配布の手段ではない | — | — |

### 7.4 ソース・設定・トークンを配る型

| 方式 | 中身 | 成立性 | 出所 |
| --- | --- | --- | --- |
| **Mitosis**(1 つの JSX 方言から各フレームワーク向けを生成) | React・Vue・Angular・Svelte・Solid・Qwik・Alpine などの「ネイティブなフレームワークのコード」へコンパイル。「Web Components の落とし穴を避ける」と自己規定。`@builder.io/mitosis` 0.14.2(2026-10-28)。README の表では各ターゲットは Beta、MIT | コア + ラッパー(別担当)の自動化版。0.x のままで各出力が Beta | https://github.com/BuilderIO/mitosis [一次] / https://hysenlabs.com/en/projects/builderio-mitosis [二次] |
| **JSON スキーマ駆動のフォーム**(JSON Forms) | `@jsonforms/core` + React/Angular/Vue のバインディング + レンダラ集(Material、vanilla、Vuetify)。独自レンダラを足せる | フォームに限る。ファイル一覧や履歴の UI には当たらない | https://jsonforms.io/docs/architecture [一次] |
| **生成 UI のプロトコル**(A2UI、AG-UI、Open-JSON-UI) | **A2UI**(Google、Apache 2.0): エージェントが UI を宣言的な JSON(JSONL のストリーム)で出し、クライアントが**自分の部品**(React・Lit・Angular・Flutter・SwiftUI・Compose)で描く。**AG-UI**(CopilotKit 発、MIT): エージェントとフロントのイベントのプロトコル(HTTP POST + SSE)。A2UI を載せて運ぶ。版は v0.9 と v1.0 の記述が混在 | UI を**部品のカタログ + データ**で配る型。実行コードを送らないので信頼境界が浅い。利用者の側にレンダラが要る。MCP Apps(HTML を送る)と対になる選択肢として当事者が並べている | https://www.copilotkit.ai/blog/the-developer-s-guide-to-generative-ui-in-2026 [一次(CopilotKit)] / https://dev.ejohnny.ro/a2ui-google-generative-ui-framework [二次] / https://a2ui.sh/articles/a2ui-vs-ag-ui [二次] |
| Adaptive Cards、Server-Driven UI 一般 | 今回は確かめていない | — | [未取得] |
| **デザイントークンの配布** | **DTCG の仕様は 2025.10 が最初の安定版**(2025-10-28 の Final Community Group Report。W3C の標準化過程には無い)。キーは `$value`/`$type`/`$description`、拡張子 `.tokens.json`。**Style Dictionary v5 は 2025.10 を部分対応**(色・寸法・時間。公式が「完全対応はまだ」と書く。v5.7.1 が 2026-10-24) | UI そのものは配らない。**iframe・Shadow DOM・素の DOM のどの方式でも、利用者のテーマを受け取る入力の形式**として使える | https://useuix.com/blog/style-dictionary-dtcg-2025 [二次] / https://help.zeroheight.com/hc/en-us/articles/48049028236187 [一次(採用者)] |
| **CSS だけ配る(クラス名の契約)** | DocSearch の `@docsearch/css`(変数・ボタン・モーダルに分割)が現行の実例。instantsearch.css・Pico・Open Props は今回確かめていない | マークアップは利用者が書く(か、4 節の断片が持つ)。JS の挙動は別に要る | https://docsearch.algolia.com/docs/v4/styling [一次] |
| **Declarative Shadow DOM を使った HTML のみの配布** | `<template shadowrootmode>` は**初回の HTML パース**では shadow root になるが、`innerHTML` と `DOMParser` では付かない。取得した断片へ使うには `setHTMLUnsafe()` / `parseHTMLUnsafe()`(Baseline 2025)。名前のとおりサニタイズしないので信頼できるマークアップだけ。対応は Chrome 111 / Firefox 123 / Safari 16.4 | サーバーが返す断片に様式を閉じ込められる(4 節の様式の問題を緩める)。対話には JS が要る。利用者のフレームワークが `innerHTML` 経由で入れると効かない | https://developer.mozilla.org/en-US/docs/Web/API/ShadowRoot/setHTMLUnsafe [一次] / https://umesh-malik.com/blog/shadow-dom-innerhtml-not-working [二次] |
| CLI のスキャフォールド(create-xxx)、npm のソース配布(Svelte/React の部品集)、Storybook | 別担当(shadcn レジストリ、コア + ラッパー)と重なる。`npm create @builder.io/mitosis@latest` のような雛形生成は現役の配り方 | 利用者がソースを持つ型。更新の追随は利用者の作業 | https://github.com/BuilderIO/mitosis [一次] |

### 7.5 調査で足した候補(依頼の列挙に無かったもの)

1. **リモート DOM(Shopify remote-dom / 旧 remote-ui)**: 第三者のコードを隔離した文脈(Worker か iframe)で走らせ、**ホストが許した部品だけ**をホストの DOM へ描かせる。「描ける部品・場所・API をホストが完全に制御する」。iframe の隔離と、ホストの見た目への統合を両立する型。MCP-UI の系譜でも使われる(後者は今回確かめていない)。https://github.com/Shopify/remote-dom/issues/245 [一次]
2. **「JS は iframe、DOM はホストの shadow DOM」の折衷**(wujie、Web Fragments の reframing): どちらも**同一オリジンの iframe** が前提なので、別オリジンのサーバーの UI をそのまま載せるには 7.2 のプロキシが要る。3.1 節。
3. **カスタム要素の殻 + iframe**(Lightning Out 2.0): 利用者には HTML の要素として見え、隔離は iframe。1.2 節。
4. **MCP Apps の `app-bridge` で利用者のアプリを MCP ホストにする**: 7.1 節。
5. **サーバー自身が埋め込みスクリプトを配る**(AnythingLLM・Chatwoot・Metabase の型): 版の一致が構造的に保証される。2.3 節。
6. **cookieless embed**(Looker): 第三者 Cookie に依存しない iframe の認証の型。1.2 節。
7. **oEmbed の discovery**: UI の URL を貼ると埋め込み HTML が得られる発見の仕組み。CMS・Wiki・ノートアプリへ「ファイルのプレビュー」を貼る用途なら現役。6 節。
8. **Liferay 型の「リモートのカスタム要素を登録する」ポータル**: 社内ポータルが相手なら、カスタム要素(別担当)がそのまま載る受け皿が既にある。6 節。

---

## 実測で確かめるべき点

1. `https://` の利用者ページに `<iframe src="http://localhost:8787/…">` を置いたときの挙動を **Chrome・Firefox・Safari の現行版**で(mixed content の例外が Safari でも効くか。MDN の旧版の複製は「Safari は許さない」)。`127.0.0.1` と `localhost` の差、LAN の IP・`.local` で遮断されること。
2. 同じ構成で Chromium の Local Network Access の許可プロンプトが **iframe の読み込み**と **iframe 内からの fetch** のどちらに出るか、`allow="local-network-access"` / `allow="local-network; loopback-network"` の要否(別担当の結果と突き合わせる)。
3. `http://localhost` で `Secure` / `SameSite=None` / `Partitioned` の Cookie が各ブラウザで保存・送信されるか(iframe 内のセッションを Cookie で持てるか。持てないならトークン + ヘッダへ寄せる)。
4. iframe 要素へ `color-scheme: dark` を当てたとき、中の `prefers-color-scheme` が切り替わるかを 3 ブラウザで。透過背景が保たれる条件。
5. iframe 内のストレージ(`localStorage`・IndexedDB)が、同じサーバーを直接開いたタブと分かれること(UI の設定を保存する設計への影響)。
6. `ResizeObserver` + postMessage の自作リサイズと open-iframe-resizer(MIT)の比較(ちらつき、初回の高さ、仮想スクロールとの相性)。
7. iframe 内のモーダル・コンテキストメニュー・ドラッグ&ドロップ(ファイルのアップロード、ホストからのドロップ)の挙動。親側へ描かせる契約が要るか。
8. htmx の断片を別オリジン(`http://localhost:8787`)から取る最小構成: htmx 2(`selfRequestsOnly=false` + `validateUrl`)と htmx 4(`mode:"cors"`)でのプリフライトと必要な CORS ヘッダ。React/Vue の管理下の DOM へ差したときの再描画での消失。
9. `<include-fragment src>` と Declarative Shadow DOM の断片(`setHTMLUnsafe`)を別オリジンから取る構成が動くか。
10. MCP Apps: 既存の MCP サーバーへ `ui://` リソースを足し、Claude Desktop・VS Code で描けるか。同じ単一 HTML を素の iframe でも使えるか(`ext-apps/app-bridge` を利用者のページに置いた場合を含む)。View からの外部接続(`ui.csp` の `connectDomains` に `http://localhost:8787` を書けるか)。
11. Module Federation のリモートを別オリジンの `mf-manifest.json` から読む構成で、ホストと React の版が違うときに実際に何が起きるか(警告で進んだ後のエラー)。
12. リバースプロキシで `/filetto/` 配下へ載せたとき、サーバー(Hono)と UI がベースパスつきで動くか。
13. Blazor のカスタム要素・Flutter の multi-view の初回ロードの大きさ(比較の基準値として。今回は数値を取っていない)。

## 確かめられなかったこと

- **Metabase の `<metabase-dashboard>` が内部で iframe を使うこと**: 公式ドキュメントの取得できた範囲には「Web components」「React SDK の上に作られている」「CORS の許可オリジンを登録する」までしか無く、内部の描画先の記述は見つけられなかった。`embed.js` のソースも読んでいない。
- Chrome の第三者 Cookie の決定(2024-07-22、2025-04-22、2025-10-17)は、Privacy Sandbox ブログの本文を取得できず、二次情報(複数が一致)と公式の状態表だけで書いた。
- Safari ITP の現行の細目、Safari の mixed content の現行の扱い(`http://localhost` の例外の有無)。
- Stripe Elements、YouTube IFrame Player API、CodeSandbox、Calendly、Disqus、Utterances、Plausible、Google Picker、Auth0 Universal Login の一次情報。Stripe は二次情報だけ、ほかは名前を挙げたにとどまる。
- giscus の `ADVANCED-USAGE.md` 本体(postMessage の契約は利用者の実装例でだけ確認)。
- AnythingLLM の埋め込みウィジェットの描画先(iframe か Shadow DOM か素の DOM か)。本家の README の抜粋には無く、フォークの README にだけ「iframe or shadow DOM」とある。
- Comlink の版と保守状況。Penpal と Zoid の最新の版番号(リポジトリの更新日だけ確認)。
- Module Federation 2.0 の現行の版番号は二次情報(2.9.3、2026-11-03)。`@module-federation/vite` の版番号。
- micro-app・Luigi の公式ドキュメント、Unpoly、Alpine AJAX、Laravel Livewire の別オリジン埋め込み、Datastar の別オリジンでの扱い。
- Yew / Leptos / Dioxus のカスタム要素化、Compose Multiplatform for Web の安定度、Blazor WebAssembly の現行の配布サイズ、Nutrient Web SDK の構成、Figma・SQLite Wasm・ffmpeg.wasm の構成。
- JSR 168/286/362・WSRP・OpenSocial・Google Gadgets・Web Intents・Java アプレット・Flash・ActiveX・AMP の現状、Salesforce Canvas、Grafana のプラグインの仕組み、SPFx の現行の版。
- Adaptive Cards、instantsearch.css、Pico、Open Props、Storybook での配布。
- A2UI の現行の版(v0.9 と v1.0 の記述が二次情報の間で食い違う)。
- htmx 2.x の現行の版番号(2.0.11 は二次情報)。htmx の公式のセキュリティのページ本体(`selfRequestsOnly` の既定値は複数の二次情報と htmx 4 の公式リファレンスの対比で確認)。
- iframe の `title`(WCAG の該当節)、SEO での iframe の扱い、`<embed>`/`<object>` と iframe の機能差、ブックマークレットと CSP、Electron/Tauri の WebView は、出所を取らずに一般則として書いた箇所がある(本文に「今回の出所なし」と注記)。
- MDN の `sandbox` と `X-Frame-Options` 以外の恒常的な仕様(`frame-ancestors` の構文、Permissions Policy の全体)は検索の抜粋で触れた範囲だけ。
