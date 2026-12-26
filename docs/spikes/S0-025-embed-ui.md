---
id: S0-025
stage: S0 探索
issue: "企画書の「Filetto を部品として自分のシステムへ組み込むエンジニア」「ヘッドレス UI の方針により、見た目は利用者が変えられる」を受ける受入基準・品質条件・判断記録が無く、ADR-0003(SvelteKit の静的出力)は独立した画面を配る決定だった。利用者が自分の Web アプリへ UI を組み込み、カスタマイズできる方式を選ぶ材料が要る"
status: 実測済み(単一の試行。Windows 11、Node.js v26.13.0、Playwright 1.66.1 の chromium 161・firefox 162・webkit 27.2。Safari の実機、スクリーンリーダー、公開アドレスの https ページからの接続は未測定)
verdict: 机上で 21 方式を並べ、Web Components(Svelte 5・Lit)、ヘッドレスのコア+アダプタ、iframe・埋め込みスクリプト・逆プロキシの 3 系統を見本で測った。6 つのカスタマイズの要求を全部満たしたのはヘッドレスのコア+アダプタだけで、利用者が書く量は 31〜38 行。Shadow DOM のカスタム要素は置くだけなら 1〜2 行で様式の隔離が完全だが、行の構造の指定・ホストのクラスの適用は部品が口を用意した分だけ。別オリジンの iframe は行の差し替えとホストの CSS の適用ができない。https のページから http://localhost への接続は webkit で全部遮断された
date: 2026-12-26
---

# S0-025 UI を利用者のアプリへ組み込む方式の調査と実測

ADR-0003(WebUI は SvelteKit の静的出力)を見直す判断の材料です。机上調査と実測は、AI の担い手(Claude Code のセッションが起こした別のエージェント)が行いました。結論・推奨は含めず、観測した事実と、観測に基づく得失だけを書きます。実測のうち混在コンテンツの 1 件(4.4 節)は、起こした側のセッションがスクリプトを流し直して同じ結果を得ています。ほかは流し直していません。実測の詳細(コード片・ブラウザごとの表・再現の手順)は [`S0-025/`](./S0-025/) の `measure-*.md` にあります。見本のコードはリポジトリに入れていません(記録の中の「s0025/…」は、測ったときの作業用の置き場です)。

## 0. 測定の環境と見本

| 項目 | 値 |
| --- | --- |
| OS / Node.js | Windows 11 / v26.13.0 |
| ブラウザ | Playwright 1.66.1 同梱の chromium 161.0.8219.4・firefox 162.0.1・webkit 27.2。**webkit は Playwright の Windows 用ビルドで、Safari の実機と同一ではない** |
| ホスト | 素の HTML(ビルドなし)と React 19.3.1 + Vite 8.4.6。Vue 3・Svelte 5 はヘッドレスのアダプタの確認だけ |
| サーバー | F-001 Task-3 の時点の Filetto(`createApp`。Hono 5.0.5)。API は `GET /api/health` と `GET /api/files` の 2 つだけ |
| 見本の UI | ファイルの一覧(42 行)、ディレクトリの移動、パンくず、選択のイベント、読み込み中とエラーの表示 |

見本は読み取りの一覧だけです。ゴミ箱・履歴・検索・ダイアログを含む UI では測っていません。

## 1. カスタマイズの要求(測る物差し)

方式を横並びにするため、利用者の要求を 6 つ置きました。

| 記号 | 要求 |
| --- | --- |
| (i) | 色・余白・フォントを変える |
| (ii) | 偶数行だけ・最後の行だけ見た目を変える |
| (iii) | 行の描画を、利用者の独自のマークアップやコンポーネントへ差し替える |
| (iv) | パンくずを消す・ツールバーへ利用者のボタンを足す |
| (v) | 文言を差し替える |
| (vi) | 利用者の Tailwind やグローバル CSS のクラスを内部の要素へ当てる |

## 2. 候補の一覧(机上調査)

机上調査は 5 つの部分に分けて行った(Web Components / ヘッドレスとコア+アダプタ / 組み込み前提の既存製品 / iframe・埋め込みスクリプト・マイクロフロントエンド・HTML over the wire・Wasm ほか / 別オリジンの接続の制約)。出所の URL は各部分の記録([`S0-025/`](./S0-025/) の `part-a`〜`part-e`)にあり、ここには方式と、Filetto の要求(利用者が自分の Web アプリへ組み込み、UI をカスタマイズする)に照らした事実だけを置く。採否は書かない。

### 利用者のページの DOM へ直接描く方式

| # | 方式 | 利用者の組み込み方 | カスタマイズの口 | 実在の例 | 机上で分かった制約 |
| --- | --- | --- | --- | --- | --- |
| 1 | Web Components(カスタム要素 + Shadow DOM) | script か npm で読み、タグを書く | CSS 変数、`::part`、スロット、属性 | Uploadcare、FilePond v5、Coveo Atomic、Orama、Pagefind Component UI、Shoelace 系、Swiper Element | `::part` に構造の擬似クラスを付けられない。ARIA の ID 参照が境界を越えない(Reference Target は主要ブラウザで揃っていない)。同じタグ名を 2 回定義できない。Svelte 5 のカスタム要素には公式の「制約」が 8 項目ある |
| 2 | ライト DOM のカスタム要素(Shadow DOM なし) | 同上 | 利用者の CSS がそのまま届く | 「HTML Web Components」 | 様式の隔離が無い。スロットが使えない |
| 3 | ヘッドレスのコア(状態と操作だけ)+ フレームワークごとの薄いアダプタ | npm。マークアップは利用者が書く | すべて(描画が利用者の側にある) | TanStack、Zag.js / Ark UI、InstantSearch のコネクタ、Coveo Headless、Uppy のフック、EmbedPDF のヘッドレス層 | 利用者が書く量が最も多い。アダプタの数だけ保守が要る。ラッパーの打ち切りは実際に起きている(Swiper、Algolia、Supabase Auth UI、Clerk Elements) |
| 4 | 素の JS のコア + 出来合いの UI(命令的に `mount(el, opts)`)+ 薄いラッパー | script / npm | オプション、CSS 変数、レンダー関数の差し替え | Uppy Dashboard、instantsearch.js、DocSearch、FullCalendar、AG Grid | 内部に別の描画ライブラリ(Preact など)を抱えると、利用者のフレームワークの部品を差し込むのに橋渡しが要る |
| 5 | 特定のフレームワークの部品だけ(React など)+ 非対応向けに同梱ビルド | npm / CDN | props、レンダー関数 | Box UI Elements、CKBox、Chonky、Cubone | 他のフレームワークの利用者は同梱ビルド(大きい)を使う |
| 6 | フレームワークごとに別実装し、状態・通信の層を共有 | npm | 各フレームワークの流儀 | SVAR(React / Vue / Svelte)、InstantSearch 系 | 実装の数だけ保守が要る |
| 7 | 1 つのソースから各フレームワーク向けを生成(Mitosis) | npm | 各フレームワークの流儀 | Builder.io | 0.x のままで、各出力は Beta |
| 8 | コードを利用者のリポジトリへコピーさせる(shadcn のレジストリ) | CLI でソースを取り込む | ソースを直接書き換える | shadcn/ui、Tiptap UI Components | 更新の取り込みは利用者の作業。React・Vue・Svelte で CLI とスキーマが別。AGPL-3.0 のコードを利用者のリポジトリへ入れる扱いは法的な確認が要る(範囲外) |
| 9 | CSS だけ配る(クラス名の契約)/ デザイントークンを配る | CSS / JSON | — | `@docsearch/css`、DTCG 2025.10 | UI そのものは配らない。どの方式とも併用する入力の形式 |
| 10 | マイクロフロントエンド(Module Federation、single-spa、Native Federation、qiankun、Piral ほか) | 利用者が枠組みを採る | 枠組みによる | Backstage のプラグイン | 利用者の側が枠組みを採ることが前提。当事者の説明は同一組織内の分業向け。共有依存の版の食い違いは警告で進み、実行時に壊れる |
| 11 | HTML over the wire(htmx、Turbo Frames、`<include-fragment>`、Datastar) | 利用者のページにランタイムを入れ、サーバーが HTML の断片を返す | 利用者の CSS | — | 断片が利用者のオリジンで解釈される(サーバー側のエスケープ漏れが利用者のアプリの XSS になる)。htmx は既定で他オリジンへ送らない。React / Vue の管理下の DOM へ差すと再描画で消える |
| 12 | リモート DOM(Shopify remote-dom) | 利用者が許した部品だけを、隔離した文脈から描かせる | 利用者の部品 | Shopify の拡張 | 利用者の側にホストの実装が要る |

### 隔離した文書へ描く方式

| # | 方式 | 利用者の組み込み方 | カスタマイズの口 | 実在の例 | 机上で分かった制約 |
| --- | --- | --- | --- | --- | --- |
| 13 | 素の iframe + URL のパラメータ | HTML 1 行 | URL のクエリ(テーマ、表示の切り替え) | Grafana のパネル、Metabase の静的埋め込み、PDF.js viewer.html | 利用者の CSS は届かない。高さが固定。モーダルが枠の中 |
| 14 | iframe + postMessage の契約 / iframe を生成する SDK | SDK の関数を呼ぶ | メッセージ、SDK の引数 | OneDrive Picker v8、Superset、Looker、ONLYOFFICE、Dify、Chatwoot | 契約の版の管理。https のページへ http の iframe は混在コンテンツ |
| 15 | カスタム要素の殻 + 中は iframe | タグを書く | 属性、テーマの API | Lightning Out 2.0、Stripe Elements、Metabase | 見た目はカスタム要素だが、制約は iframe のもの |
| 16 | サーバー自身が配る埋め込みスクリプト(script 1 行) | script タグ | `data-*`、設定オブジェクト | AnythingLLM、Chatwoot、giscus、Intercom | 版がサーバーと必ず一致する。利用者の CSP に許可が要る |
| 17 | ポップアップ + postMessage(ピッカー型) | 関数を呼ぶ | — | Dropbox Chooser、OneDrive Picker | 「選んで結果を返す」用途に限る |
| 18 | MCP Apps(`ui://` の資源をホストがサンドボックスの iframe へ描く) | MCP ホスト(Claude、VS Code など)の中に出る | ホストの様式 | `@modelcontextprotocol/ext-apps` | 普通の Web アプリへは、利用者が MCP のホスト(app-bridge)を実装しない限り描けない。Filetto は MCP サーバーを持つので、チャットクライアントの中へ UI を出す経路としては別に成り立つ |

### 配り方ではなく、接続の形を変えるもの

| # | 方式 | 中身 | 机上で分かったこと |
| --- | --- | --- | --- |
| 19 | 逆プロキシで同一オリジンにする | 利用者のアプリのオリジンに `/filetto/` を生やす | CORS・混在コンテンツ・Local Network Access・Cookie の関門がすべて消える。Filetto がサブパスの下で動けることが要る |
| 20 | BFF(利用者のバックエンドが中継) | ブラウザは利用者のバックエンドだけを呼ぶ | 同上。認証を利用者の仕組みへ寄せられる |
| 21 | 型つきクライアントを配る(Hono の `hc`、OpenAPI からの生成) | UI は配らず、API の型と呼び出しを配る | 3 の下の層になる |

### 当たらないと分かったもの

- **WebAssembly で UI を配る**: Wasm Component Model はブラウザがネイティブには読めず、UI の標準インタフェースが無い。「Wasm で配っている」製品(EmbedPDF、MuPDF.js)は計算エンジンが Wasm で、UI は JS の部品。UI ごと Wasm にするのは Blazor・Flutter・Qt・Compose のアプリの枠組みで、他人のページへ配る部品としての実例は見つからなかった。Filetto は、重い計算をブラウザの側に持たない
- Isolated Web Apps(対応環境が ChromeOS だけ)、ブックマークレット(ページの CSP に阻まれる)、Document Picture-in-Picture(表示の場所であって配布の手段ではない。Safari は未対応)、ブラウザ拡張(利用者のアプリへ組み込む手段ではない)、Astro server islands(同じアプリの中の仕組み)

### 組み込み前提の既存製品の集計(ファイル管理・検索・文書ビューア・チャットの埋め込み。公式に確認できたものだけ)

| 配布の形 | 製品の数 |
| --- | --- |
| script / CDN で読み、命令的な API でコンテナへ描く | 22 |
| React の部品(npm) | 20 |
| 提供元のページを iframe で開く | 12 |
| Web Components | 11 |
| ヘッドレスの層を別に配る | 9 |
| 単体アプリだけ(組み込みの部品なし) | 4(Filebrowser、Open WebUI、Nextcloud、Meilisearch の mini-dashboard) |

1 つの製品が複数の形を採る場合は、それぞれに数えている。カスタマイズの口は、CSS 変数が 13、レンダー関数や部品の差し替えが 8、項目の配列でツールバーやメニューを構成するものが 6、ヘッドレスの層へ降りて UI を自作するものが 9。

### 別オリジンの接続の制約(利用者のページ → `http://localhost:8787`)

関門は独立に 3 つある: 混在コンテンツ、Local Network Access(LNA)、CORS。Cookie で認証する場合は SameSite と第三者 Cookie の関門が加わる。

| 利用者のページ | Chrome / Edge | Firefox | Safari |
| --- | --- | --- | --- |
| `http://localhost:5173`(開発中) | CORS だけ | CORS だけ | CORS だけ |
| `https://app.example.com`(公開の https) | LNA の許可プロンプト。許可で通る | 許可プロンプト。許可で通る | 混在コンテンツとして遮断(回避の設定なし) |
| LAN の別ホストの Filetto(`http://192.168.x.x`)へ | 混在コンテンツ。LNA の許可で緩む | 同左 | 通らない |

Safari で https のページから使うには、逆プロキシで同一オリジンにするか、Filetto を https で配るかのどちらかになる。

## 3. 実測の結果(横並び)

### 3.1 6 つの要求

| 方式 | (i) 色など | (ii) 行の構造 | (iii) 行の差し替え | (iv) 消す・足す | (v) 文言 | (vi) ホストのクラス |
| --- | --- | --- | --- | --- | --- | --- |
| ヘッドレスのコア + アダプタ(描画は利用者) | できた | できた | できた | できた | できた | できた |
| コア + 既定のコンポーネント(React。`renderRow` つき) | できた | できた | できた | 用意したプロップの範囲 | できた | 条件つき(Tailwind 4 の `px-6` が既定の CSS に負けた。利用者が `@import … layer(components)` を 1 行書くと効いた) |
| カスタム要素(Shadow DOM。Svelte 5・Lit とも同じ) | できた(CSS 変数) | 条件つき(`::part(row):nth-child(even)`・`:last-child` は 3 ブラウザとも無効なセレクタ。部品が `row-even`・`row-last` の part 名を出していれば変えられた) | 条件つき(レンダー関数と React の `createPortal` で描けて onClick も動いた。Shadow DOM の中へ描いた要素に Tailwind は当たらない。行ごとの名前つきスロットへ入れた子には当たる) | できた(属性・`::part`・`slot="toolbar"`) | できた | できない(部品が `adoptStyles` を用意し、利用者が CSS を CSSStyleSheet で渡せば当たった) |
| カスタム要素(ライト DOM) | できた | できた | 条件つき(レンダー関数。スロットは使えない) | 消すのはできた。ボタンの追加はできない(スロットが無い) | できた | できた |
| iframe(別オリジン) | 条件つき(中のページが公開した CSS 変数だけ) | できない(中のページが CSS の文字列を受ける契約を作ればできた) | できない(`contentDocument` は null) | 消すのは中のページのオプション。ボタンは枠の外に置き、メッセージで操作する形 | 条件つき(中のページが受ける文言の表だけ) | できない |
| iframe(逆プロキシで同一オリジン) | できた | できた(`contentDocument` へスタイルを差し込む) | できた(React の `createPortal`。3 ブラウザ) | できた | できた | 利用者の CSS を中の文書へ差し込めば当たる |

### 3.2 利用者が書く量と、配布物の大きさ

| 方式 | 利用者が書く量 | 配布物(minify 後。raw / gzip) |
| --- | --- | --- |
| ヘッドレスのコア + アダプタ | React 34 行、素の HTML 38 行、Vue 33 行、Svelte 31 行(一覧・移動・パンくず・エラー表示) | コア 2,843 / 1,334 バイト。アダプタは React 756 / 430、Vue 720 / 414、Svelte 630 / 349、素の JS 363 / 265 |
| コア + 既定のコンポーネント(React) | 6 行(import 2 行 + JSX 1 行ほか) | 上に加えて JS 2,348 / 1,099、CSS 1,451 / 581 |
| カスタム要素(Lit) | 素の HTML は script 1 行 + 要素 1 行(イベントの受け取りに 3 行)。React は JSX 1 行 + 型の宣言 28 行(手書き) | 要素 1 個 24,004 / 9,017。2 種類目の増分 +979 / +259 |
| カスタム要素(Svelte 5) | 同上 | 要素 1 個 66,784 / 25,259。2 種類目の増分 +1,708 / +426 |
| iframe + postMessage | 素の HTML は iframe 1 行 + JS 6 行。React は包む部品 22 行 + 使う側 3 行。中のページの側に 21 行 | 中のページの大きさ(測っていない) |
| 埋め込みスクリプト(サーバーが配る) | HTML 2 行 | 同上 |

### 3.3 方式ごとに分かったこと

**ヘッドレスのコア + アダプタ**

- コアは DOM に触れない素の TypeScript(依存 0)。状態・操作・購読と、role・aria・キーボード操作を返す prop getter を持たせた
- prop getter を使った 5 ホスト × 3 ブラウザで、Tab・矢印・Home/End・Space・Enter・Backspace が動いた。**使わないと、Tab が一覧に届かず、role と aria が無く、キー操作が何も起きない**(クリックは動く)
- コアの API を 1 つ増やした(並べ替え)とき、コアは 32 行追加・8 行書き換え、React・Vue・Svelte のアダプタは各 5 行追加・3 行書き換え、素の JS は 0 行。メソッド名を書かない形のアダプタ(React で 27 行)なら 0 行で済んだ
- 素の HTML で要素を毎回作り直す描き方は、Firefox でだけダブルクリックが効かなかった(要素を使い回す 5 行が要った)。スクロールの追従 3〜4 行も利用者の側に要った

**カスタム要素**

- 様式の隔離: Shadow DOM 版は、敵対的なグローバル CSS でも Tailwind v4 の preflight でも、測った約 40 項目の変化が 0。ライト DOM 版は前者で 3 項目、後者で 1 項目が変わった。部品から利用者のページへの漏れは 0。継承するプロパティ(`font-style`・`font-weight`)は Shadow DOM も越えた
- CSP(`style-src 'self'`): **Svelte 5 版は `<style>` 要素の注入が遮断され、スタイルが当たらない**(機能は動く。利用者が CSP へハッシュを 2 個足すと通った)。Lit 版は `adoptedStyleSheets` で通る
- React 19: オブジェクトと関数はプロパティへ入り、`onfiletto-select` でイベントを受けられた。**要素の定義が React の初回描画より後になると、オブジェクトが属性 `"[object Object]"` になる**(Svelte 版は例外で何も描かず、Lit 版は描くが値が失われる)
- Svelte 5 固有: export した関数はマウント前に存在せず、追加直後の呼び出しは TypeError。要素を外して付け直すと作り直しになり、移動先が戻る(Lit 版は保つ)。`on` で始まるプロパティは Svelte と React 19 のホストからはイベントリスナ扱いで値が届かない
- アクセシビリティ: 内部の要素から利用者のページの見出しの ID を参照する `aria-labelledby` は Shadow DOM 版では届かない(文字列で渡して中の `aria-label` へ写す形は効いた)。`<label for>` はフォーカスを移さない。ディレクトリへ移動した後、フォーカスが body へ落ちた(見本の実装の事実)
- 同じタグ名の二重定義は先勝ちで、2 つ目のバンドルは NotSupportedError で中断し、同じバンドルの後続の要素も定義されない。利用者が別名で定義する形と Scoped Custom Element Registry では共存できた

**iframe・埋め込みスクリプト**

- 高さの自動調整(ResizeObserver + postMessage の自作)は、3 ブラウザとも 150px からいったん 29〜38px へ縮み、その後 1754〜1888px へ伸びた。chromium の Layout Shift は合計 0.042
- 枠 200px の中のダイアログは 320px の指定が 166px へ縮んだ。コンテキストメニューは枠の端で下 37px・右 126px が切れた
- iframe 要素へ当てた `color-scheme` は、3 ブラウザとも中の `prefers-color-scheme` へ伝わった。出荷時に近い設定の chromium・firefox では、別サイトの親の下の localStorage は直接開いたタブと分かれた
- 埋め込みスクリプトの版がサーバーと一致するのは `Cache-Control: no-cache` + ETag のときだけ(`max-age=3600` では、サーバーを上げてもスクリプトは古いままだった。chromium だけで確認)
- 利用者の CSP に要る許可: iframe 型は `script-src` + `frame-src`、要素型は `script-src` + `connect-src`

**型つきクライアント**(サーバーは 2 経路の写しで測った。Filetto 本体では試していない)

- Hono の `hc`: いまの `app.ts` の書き方(戻り値が `Hono`)では型が付かず `unknown` になる。メソッドチェーンへ書き換えると付く。利用者にも hono の型が要り、無いと `skipLibCheck: true` のとき誤りにならず `any` になった。4,947 / 2,164 バイト
- OpenAPI: `@hono/zod-openapi` 1.7.0 は hono 5.0.5 で動き、`openapi-typescript` + `openapi-fetch`(6,566 / 2,606 バイト)で型つきで呼べた。利用者に hono も zod も要らない。検証の誤りの応答の形は、Filetto のいまの形(`{error:{code,message}}`)と別だった

**コードをコピーさせる型(shadcn のレジストリ)**

- `shadcn add <URL>` で 4 ファイルが入り、import が書き換わって動いた。配布側を更新した後、`--diff` は配布側の変更と利用者の編集を区別なく並べ、`--overwrite` は利用者の編集を消した。マージの手段は無かった
- shadcn-vue は同じ定義を読めたが import の書き換え先が置き場所と合わず、shadcn-svelte はスキーマの誤りで読めなかった

## 4. 別オリジンの接続

### 4.1 逆プロキシ(同一オリジン)

- Vite の `server.proxy` と Node の素の http プロキシで結果は同じ
- UI が API を相対 URL で引けば、プロキシが接頭辞を外す構成ではベースパスの設定なしで動いた。絶対パスで引く UI は 404。接頭辞を外さない構成ではサーバーの側にベースパスが要る
- プロキシが Host を書き換えない構成で、利用者がアプリを localhost 以外の名前で開くと 403 `forbidden-host`(`allowedHosts` への登録が要る)
- 同一オリジンにしても、書き込み(POST など)には Origin が付く。親が localhost 系でなければ `allowedOrigins` への登録が要る(未登録は 403 `forbidden-origin`)

### 4.2 CORS と Cookie

- `http://localhost:*` の利用者のページからは CORS だけで通る。未登録の Origin は 403
- いまの `app.ts` は `Access-Control-Allow-Credentials` を返さないので、`credentials: 'include'` は 3 ブラウザとも失敗する
- `SameSite=None; Secure` の Cookie は chromium・firefox で付き、webkit は `http://localhost` の Secure の Cookie を保存しなかった。出荷時に近い設定の firefox では、別サイトの親の下で Cookie が 1 つも付かなかった。**Cookie による別オリジンの認証は、ブラウザで挙動が割れる**

### 4.3 いまのサーバーについて分かったこと

- `Content-Security-Policy: frame-ancestors` を返していないので、UI のページを置けば、どのオリジンからも枠に入れられる。iframe の読み込みと、その中からの同一オリジンの GET には Origin が付かず、いまの Origin の検査を通る(いまは UI のページが無いので、該当する経路は無い)
- プリフライトの `Access-Control-Allow-Methods` は `GET, OPTIONS` だけ

### 4.4 https のページから `http://localhost` へ

`https://localhost:5443`(自己署名)のページから `http://localhost:8793` と `http://127.0.0.1:8793` への fetch・iframe・script を試した。

| | chromium | firefox | webkit |
| --- | --- | --- | --- |
| fetch・iframe・script | すべて通る | すべて通る | **すべて遮断**(`requested insecure content`) |

- `localhost` と `127.0.0.1` の差は無かった
- loopback のページから出した要求なので、**Local Network Access の許可プロンプトは再現できていない**(公開アドレスの https のページが要る)。chromium の試験用の指定でページを公開アドレス扱いにすると、権限が無ければ全部遮断、許可すれば全部通過した。遮断の文言は CORS の誤りに似た形だった

## 5. 測っていないこと

- Safari の実機(webkit の列はすべて Playwright のビルド)、スクリーンリーダー(NVDA・VoiceOver)
- 公開アドレスの https のページからの接続(許可プロンプトの表示と文言、firefox の Local Network Access)、LAN の別ホストで待ち受ける Filetto
- SSR(Next.js・Nuxt・SvelteKit の中でのカスタム要素とコア)、npm のパッケージとしての配布と import、型の自動生成
- ゴミ箱・履歴・検索・ダイアログを含む UI での、アダプタの行数とカスタム要素の part の数
- 性能(多数の行、仮想スクロール)、iframe のドラッグ&ドロップ、逆プロキシ経由の SSE・Range 要求・大きなファイル
- MCP Apps(`ui://` の資源を Claude や VS Code の中へ描く経路)、Mitosis、リモート DOM、HTML over the wire、マイクロフロントエンドは机上だけで、見本を作っていない
- AGPL-3.0 のコードを「コピーさせる型」で配ったときの扱い(法的な確認が要る)
- 少人数での保守の量は、見本の規模(一覧 1 つ)からの外挿になる
