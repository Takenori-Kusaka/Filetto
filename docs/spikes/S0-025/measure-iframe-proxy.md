# S0-025 実測: iframe・埋め込みスクリプト・逆プロキシ・別オリジンの接続の制約

実測日 2026-12-26。動かして確かめた事実だけを書く。推測は「未確認」と明記する。生の結果は `s0025/iframe/results/*.json`。

## 0. 環境

| 項目 | 版 |
| --- | --- |
| OS | Windows 11 Pro 10.0.26300 |
| Node.js / npm | v26.13 / 11 |
| Filetto | `Filetto-work` の dist(Task-3 時点)、Hono 5.0.5、`@hono/node-server`。ハーネス `s0025/harness/serve.mjs`(変更なし) |
| Playwright | 1.66.1 |
| chromium | 161.0.8219.4(Chrome for Testing、headless、リビジョン 1260) |
| firefox | 162.0.1(リビジョン 1589) |
| webkit | 27.2(リビジョン 2413。Windows 用の Playwright ビルド) |
| ホスト側 | React 19.3.1 / react-dom 19.3.1 / Vite 8.4.6 / @vitejs/plugin-react 6.4.0 |
| 証明書 | OpenSSL 3.2.3 で作った自己署名(SAN: localhost・127.0.0.1)。システムの証明書ストアには入れていない |

- 既にあった chromium-1259・firefox-1497・webkit-2336 の 3 つすべてに合う playwright の版は無かった(1.66.0 は chromium 1259 / firefox 1586 / webkit 2405)。1.66.1 を入れ、`npx playwright install chromium firefox webkit` を実行した。
- **Playwright は既定でブラウザの出荷時の設定を変えている**(1.66.1 の `coreBundle.js` と firefox の `playwright.cfg` を読んで確認)。chromium は `--disable-features` に `ThirdPartyStoragePartitioning` を含み、firefox は `network.cookie.cookieBehavior=4`(コメント「Disable first-party-based cookie partitioning」)。ストレージと Cookie の実測は、「Playwright の既定」と「出荷時に近づけた設定」(chromium はこの無効化を外す、firefox は `cookieBehavior=5`)の 2 通りで行った(`tests/lib.mjs` の `RELEASE_LIKE`)。webkit には対応する切り替えが無い。
- **Playwright の webkit は Safari と同一ではない**(Windows 用のビルド。ITP・Keychain・macOS のネットワーク層を持たない)。webkit の列は「WebKit エンジンの Playwright ビルドでの挙動」であり、Safari の実機の挙動とは限らない。

## 1. 構成

```
s0025/iframe/
  filetto-server.mjs        Filetto の起動(ハーネスの wrap で経路を足す)。8793 と 8794(ベースパス /filetto-base つき)
  embed/browser.html        一覧 UI のページ /embed/browser(素の JS・119 行・6.7 KB)
  embed/embed.js            埋め込みスクリプト /embed.js(77 行・4.5 KB)
  hosts.mjs                 素の HTML のホスト(http 5202)、同じページの https 版(5443)、Node の素の http プロキシ(5203)
  host-static/pages/*.html  ホスト側の素の HTML
  host-react/               React 19 + Vite のホスト(5201)。FilettoFrame.jsx が iframe を包む部品
  vite.config.js            server.proxy(/filetto/・/filetto-co/・/filetto-base/)
  tests/*.mjs               Playwright のスクリプト
  results/*.json, *.png     実測の生データ
```

- 足した経路(`/embed/browser`・`/embed.js`・Cookie の実測用の 3 経路・`/api/version`)は、**Filetto の Hono アプリ自身へ `app.get` で登録した**。したがって既存の `app.use('*')` の Host・Origin の検査をそのまま通る(検査を迂回していない)。
- UI のページは API を**ページからの相対 URL**(`new URL('../api/files', location.href)`)で呼ぶ。`?abs=1` を付けると絶対パス `/api/files` を使う(サブパス配下で壊れる側の見本)。
- 子(iframe の中)が受ける親のオリジンは、サーバーが `allowedOrigins` をページへ埋め込み、`localhost 系 + allowedOrigins + 自分のオリジン`だけを受ける。

## 2. 再現の手順

```
cd s0025/iframe
npm install && npx playwright install chromium firefox webkit
# 証明書(certs/ に無い場合)
MSYS_NO_PATHCONV=1 openssl req -x509 -newkey rsa:2048 -nodes -keyout certs/key.pem -out certs/cert.pem -days 30 \
  -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,DNS:app.example.test,IP:127.0.0.1"
node start-all.mjs            # 8793・8794・5201・5202・5203・5443 を起動し、pid を .pids へ書く
node tests/a-iframe.mjs       # A-1〜A-5
node tests/a1-react.mjs       # A-1 の React 側
node tests/a4-extra.mjs       # A-4 の補足(localStorage の分割・color-scheme)
node tests/b-script.mjs       # B-6(8794 を一時的に立て直し、最後に元へ戻す)
node tests/c-proxy.mjs        # C-7
node tests/d-mixed.mjs        # D-8
node tests/d-cors-cookie.mjs  # D-9
node tests/d9-extra.mjs       # D-9 の補足
node tests/count-lines.mjs    # 実装量(#region の行数)
node stop-all.mjs             # 止める
```

実測の後、全プロセスを止め、8793・8794・5201〜5203・5443 が空いていることを `netstat` で確かめた。

---

## A. iframe

### A-1 ホスト側が書く量(テーマを渡す・選択を受ける)

`#region` で囲んだ範囲の、空行とコメントを除いた行数(`results/line-counts.json`)。

| 置き場所 | 内容 | 行数 |
| --- | --- | --- |
| ホスト・素の HTML(postMessage) | `message` の受信(オリジンと送り元の検査)+ `ready` を受けてテーマを送る + 選択を受ける | 6 行 + `<iframe>` 1 行 |
| ホスト・素の HTML(高さ) | `resize` を受けて `style.height` を変える | 1 行(上の受信の中) |
| ホスト・素の HTML(URL のクエリ) | `<iframe src="…?--fl-accent=…&--fl-font=…&--fl-row-pad=…&breadcrumb=0">` | 2 行(JS は 0 行) |
| ホスト・React | 再利用する部品 `FilettoFrame.jsx`(テーマ・文言・高さ・選択・移動) | 22 行 |
| ホスト・React | 使う側(`theme`・`labels` の `useMemo` 2 行 + `<FilettoFrame …/>` 1 行) | 3 行 |
| 子(Filetto 側) | postMessage の受信(オリジンの検査、`config`・`navigate` の適用)と送信 | 21 行 |
| 子(Filetto 側) | クエリでのテーマ・パンくずの受け取り | 2 行 |
| 子(Filetto 側) | 高さの通知(ResizeObserver) | 3 行 |

- 3 ブラウザとも、postMessage で渡した `--fl-accent`(#d6336c)・`--fl-font`(Georgia, serif)・`--fl-row-pad`(10px)が子の計算済みスタイルへ反映され、子でファイルを選ぶと親に `docs/file-1.txt` が届いた(`results/a-iframe.json` の `a1_postMessage`)。React 側も同じ(`results/a1-react.json`)。React の props を変える(色を #2f9e44 へ)と、再読み込みなしで子の `--fl-accent` が変わった。
- クエリで渡す形も 3 ブラウザで同じ計算済みスタイルになった(`a1_query`)。
- postMessage とクエリの違いとして実測できたこと:
  - クエリは**初回の描画から**テーマが当たる。postMessage は子の `ready` の後に当たるので、行の余白を変えるテーマでは高さが 1 回余分に変わった(A-2)。
  - クエリは値を変えるたびに `src` が変わり iframe を読み込み直す(今回は動的な切り替えをクエリでは実装していない)。postMessage は読み込み直さない。
- 子が親のオリジンを知る手段は自作が要った。今回は「子が `ready` を `targetOrigin: '*'` で送る(中身は機密でない)→ 親が `config` を返す → 子は `event.origin` を許可リストと照らし、以後はそのオリジンだけへ送る」。

```html
<!-- ホスト側(素の HTML)の全量 -->
<iframe id="f" title="Filetto" style="width:100%;height:150px;border:0"></iframe>
<script>
const CHILD = 'http://localhost:8793', frame = document.getElementById('f');
const theme = { '--fl-accent': '#d6336c', '--fl-font': 'Georgia, serif', '--fl-row-pad': '10px' };
window.addEventListener('message', (e) => {
  if (e.origin !== CHILD || e.source !== frame.contentWindow || e.data?.source !== 'filetto') return;
  if (e.data.type === 'ready') frame.contentWindow.postMessage({ target: 'filetto', type: 'config', theme }, CHILD);
  if (e.data.type === 'select') console.log(e.data.entry.path);
  if (e.data.type === 'resize') frame.style.height = `${e.data.height}px`;
});
frame.src = `${CHILD}/embed/browser?path=docs`;
</script>
```

### A-2 高さの自動調整(ResizeObserver + postMessage の自作。`docs/` の 42 行)

親のスクリプトの開始からの経過時間(ms)と、子が通知した高さ(px)。iframe の CSS の初期値は 150px。表示域は 1280×720。

| ブラウザ | テーマを postMessage で渡す | テーマをクエリで渡す | 最終の高さ | 中のスクロールバー |
| --- | --- | --- | --- | --- |
| chromium | 14ms: 30 → 51ms: 1412 → 67ms: 1888(**3 回**) | 29ms: 38 → 63ms: 1888(2 回) | 1888 | なし(scrollHeight = clientHeight) |
| firefox | 27ms: 30 → 83ms: 1754(2 回) | 24ms: 38 → 82ms: 1754(2 回) | 1754 | なし |
| webkit | 33ms: 29 → 65ms: 1412 → 97ms: 1756(**3 回**) | 32ms: 37 → 62ms: 1756(2 回) | 1756 | なし |

- 初回の高さ: **データが届く前の空の一覧(パンくず + 見出し行)の高さ 29〜38px が最初に通知され、iframe が 150px からいったん縮み、その後 1400〜1900px へ伸びた**。3 ブラウザとも起きた。
- postMessage でテーマ(行の余白 6px → 10px)を渡すと、chromium と webkit では「既定の余白での高さ 1412」→「テーマ適用後の高さ」と**もう 1 段**変わった。firefox では 1 回にまとまった。クエリで渡すとこの段は出なかった。
- 親ページのずれ(chromium の Layout Shift API): 2 回、値 0.0067 と 0.0356(合計 0.042)。iframe の下の本文の位置は 226px → 1964px へ動いた。firefox・webkit は Layout Shift API が無く、値は取れていない。
- 中身が減ったとき(`images/` へ移動 = 1 行): iframe は 125 / 114 / 116px へ縮んだ(`documentElement.getBoundingClientRect().height` を通知する形なら、枠より中身が小さくても縮む)。
- 目で見たちらつきの評価(録画・フレーム単位の計測)はしていない。上は高さの変化の回数と時刻だけ。
- open-iframe-resizer(MIT)との比較、仮想スクロールとの相性は測っていない。

### A-3 カスタマイズの範囲(別オリジンの iframe)

| 要求 | 結果 | 確かめた内容 |
| --- | --- | --- |
| (i) 色・余白・フォント | **条件つき**: 子が公開した CSS 変数に限る | `--fl-*` を postMessage / クエリで渡すと反映(A-1)。子が変数にしていない性質は変えられない |
| (ii) 偶数行・最後の行だけ見た目を変える | ホストの CSS からは**できない** / **条件つき**: 子が CSS の文字列を受ける契約を持てばできる | ホストのグローバル CSS `tr:nth-child(even){background:red !important}` を置いても、子の 2 行目の背景は `rgba(0,0,0,0)` のまま(3 ブラウザ)。子へ `{type:'config', css:'tbody tr:nth-child(even){…} tbody tr:last-child td{…}'}` を送る契約を作ると、2 行目 `rgb(240,240,255)`・最後の行 `font-weight:700` になった。この契約は、ホストが子の内部の DOM 構造(`tbody tr`)へ依存する |
| (iii) 行の描画をホストのマークアップ / React コンポーネントへ差し替える | **できない** | `iframe.contentDocument` は `null`。`contentWindow.document` は SecurityError(chromium: `Blocked a frame with origin "http://localhost:5202" from accessing a cross-origin frame.` / firefox: `Permission denied to access property "document" on cross-origin object` / webkit: `Blocked a frame … Protocols, domains, and ports must match.`)。ホストの React の木を子の中へ描く手段が無い。逆プロキシで**同一オリジン**にした場合は C-7 のとおり `createPortal` で差し替えられた |
| (iv) パンくずを消す・ホストのボタンを足す | 消す: **条件つき**(子がオプションを持つ)。足す: 枠の中へは**できない**、枠の外に置いて命令を送る形は**できた** | `hideBreadcrumb: true`(または `?breadcrumb=0`)で `#crumbs` が hidden。ホスト側から `{type:'navigate', path:'images'}` を送ると子が `images` へ移動(1 行)。ホストのボタンを枠の内側(行の中・パンくずの横)へ置くことは (iii) と同じ理由でできない |
| (v) 文言の差し替え | **条件つき**(子が文言の表を受ける) | `labels: {root:'ホーム', detail:'くわしく'}` でパンくずの先頭が「ホーム」、行のボタンが「くわしく」になった。子が差し替え口を用意した文言に限る |
| (vi) ホストの Tailwind / グローバル CSS のクラスを内部へ当てる | **できない** | `rowClass: 'bg-red-500'` で子の行へクラス名は付いたが(`fl-row bg-red-500`)、ホストのスタイルシートは子の文書に無いので背景は `rgba(0,0,0,0)` のまま。ホストの `.fl-row td{padding:40px !important}` も届かなかった(子の余白は 10px のまま)。本物の Tailwind のビルドは使っていない(同名のクラスをホストのグローバル CSS へ書いて代用) |

### A-4 ダイアログ・コンテキストメニュー・フォーカス・color-scheme・localStorage

**ダイアログ(`<dialog>.showModal()`。CSS で 420×320px を指定)**

| 場面 | chromium | firefox | webkit |
| --- | --- | --- | --- |
| 枠の高さ 200px 固定 | 高さが **166px へ縮む**(top 17〜bottom 183)。枠の外へは出ない | 同じ(166px) | 同じ(166px) |
| 枠を中身の高さへ伸ばした(1888 / 1754 / 1756px)状態で、1 行目の「詳細」を押す | ダイアログは**枠の中央**(枠内の y=784)に出る。親の表示域(720px)では y=818 = **表示域の外**。親はスクロールしなかった | 枠内の y=717。**親が 510px スクロールし**、表示域内(y=241)に入った | 枠内の y=718。親の表示域では y=748 = **表示域の外**。親はスクロールしなかった |

- 320px を指定したダイアログが 166px になったのは、枠の高さ 200px に対してブラウザが上限を掛けたため(中身は切れるかダイアログ内でスクロールになる)。スクリーンショット: `results/a4-dialog-fixed200.png`、`results/a4-dialog-autoheight.png`(chromium)。
- 高さの自動調整と組み合わせると、モーダルの「中央」は親の表示域の中央ではなく、**長い枠の中央**になる(chromium・webkit では押した直後に見えない)。

**コンテキストメニュー(`position: fixed`、幅 180px・高さ約 138px)**

- 枠の高さ 200px、枠の右端近く(x=1200、4 行目)で右クリック: メニューの矩形は下へ 37〜38px、右へ 126px、枠の表示域の外へはみ出し、その部分は描かれない(3 ブラウザ)。`results/a4-menu-fixed200.png`。
- ドラッグ&ドロップ(ホストから枠へのドロップ、ファイルのアップロード)は測っていない。

**フォーカス(Tab)**(`images/` を表示。子の中のフォーカス可能な要素は 4 個)

- 3 ブラウザとも同じ: 親の「前のボタン」→ Tab → 子の先頭のボタン → … → 子の最後 → Tab → 親の「後ろのボタン」。前から後ろまで Tab 5 回(= 子の 4 個 + 1)。Shift+Tab で子の最後の要素へ戻った。
- 一覧が 42 行のときは、親の次の要素へ抜けるまでに子の中のフォーカス可能な要素の数(今回の UI では 1 行に 2 個)だけ Tab が要る構造になる(42 行での回数は測っていない)。
- 親の Escape が枠内のフォーカス時に親へ届かないこと、フォーカストラップの連携は測っていない。

**`color-scheme` / `prefers-color-scheme`**(子は `<meta name="color-scheme" content="light dark">` と `@media (prefers-color-scheme: dark)` で書いてある。別オリジンの iframe)

| 条件 | chromium | firefox | webkit |
| --- | --- | --- | --- |
| OS(エミュレート)= dark、iframe に指定なし | 子 = dark | 子 = dark | 子 = dark |
| OS = light、iframe 要素に `color-scheme: dark` | Playwright のメディアの上書きあり: **子 = light のまま** / 上書きなし(`colorScheme: null`): **子 = dark** | 子 = dark | 子 = dark |
| OS = dark、iframe 要素に `color-scheme: light` | 上書きあり: 子 = dark のまま | 子 = light | 子 = light |

- 上書きなし(`results/a4-extra.json` の `colorScheme_noEmulation`)では、3 ブラウザとも、iframe 要素へ当てた `color-scheme` が子の `prefers-color-scheme` へ伝わった(ホスト自身は light のまま、子だけ dark)。
- chromium で Playwright の `colorScheme` のエミュレーションを使うと、iframe 要素の `color-scheme` より上書きが勝った(試験の設定に依る挙動)。
- CSS 変数・フォントは親から子へ継承されない(A-3 (vi) と同じ結果)。透過背景は測っていない。

**localStorage(同じサーバーを直接開いたタブで書いた値が、iframe の中から見えるか)**

| 親のオリジン | chromium(PW 既定) | chromium(出荷時に近い設定) | firefox(PW 既定) | firefox(`cookieBehavior=5`) | webkit(PW 既定のみ) |
| --- | --- | --- | --- | --- | --- |
| `http://localhost:5202`(同一サイト・別オリジン) | 見える | 見える | 見える | 見える | 見える |
| `http://127.0.0.1:5202`(別サイト) | 見える | **見えない(null)** | 見える | **見えない(null)** | 見える |

- 出荷時に近い設定では、**別サイトの親に埋めた iframe の localStorage は、直接開いたタブと分かれた**。親が `http://localhost:*`(Filetto と同一サイト)のときは分かれなかった。
- webkit は Playwright の既定でしか測れず、分かれなかった。Safari の実機でどうなるかは未確認。
- IndexedDB・Cache API は測っていない。

### A-5 Filetto 側で要る設定と、Host・Origin の検査の通り方

**枠に入れてよいかのヘッダー**(`/embed/browser` の応答へ付けて確かめた。親は `http://localhost:5202` か `http://127.0.0.1:5202`)

| Filetto の応答ヘッダー | 親 | chromium | firefox | webkit |
| --- | --- | --- | --- | --- |
| なし(**いまの app.ts**) | localhost:5202 | 埋め込める | 埋め込める | 埋め込める |
| `Content-Security-Policy: frame-ancestors 'none'` | localhost:5202 | 遮断 | 遮断 | 遮断 |
| `frame-ancestors 'self'` | localhost:5202 | 遮断 | 遮断 | 遮断 |
| `frame-ancestors http://localhost:5202` | localhost:5202 | 埋め込める | 埋め込める | 埋め込める |
| `frame-ancestors http://localhost:5202` | **127.0.0.1**:5202 | 遮断 | 遮断 | 遮断 |
| `X-Frame-Options: DENY` | localhost:5202 | 遮断 | 遮断 | 遮断 |
| `X-Frame-Options: SAMEORIGIN` | localhost:5202 | 遮断 | 遮断 | 遮断 |

- いまの app.ts は `frame-ancestors` も `X-Frame-Options` も返さないので、**どのオリジンのページからも枠に入れられる**(ヘッダーなしの行)。
- `frame-ancestors` は**ホスト名とポートまで一致**を見る(`localhost:5202` を許しても `127.0.0.1:5202` からは遮断)。`'self'` は別ポートの localhost を含まない。
- 遮断時のコンソール:
  - chromium: `Framing 'http://localhost:8793/' violates the following Content Security Policy directive: "frame-ancestors 'none'". The request has been blocked.` / `Refused to display 'http://localhost:8793/' in a frame because it set 'X-Frame-Options' to 'deny'.`(要求は `net::ERR_BLOCKED_BY_RESPONSE`)
  - firefox: `Content-Security-Policy: The page’s settings blocked the loading of a resource (frame-ancestors) at <unknown> because it violates the following directive: “frame-ancestors 'none'”` / `The loading of “…” in a frame is denied by “X-Frame-Options“ directive set to “deny“.`
  - webkit: `Refused to load http://localhost:8793/embed/browser?… because it does not appear in the frame-ancestors directive of the Content Security Policy.` / `Refused to display '…' in a frame because it set 'X-Frame-Options' to 'DENY'.`

**いまの Host・Origin の検査が iframe をどう扱うか**(Filetto が受けた要求。3 ブラウザで同じ)

| 要求 | Host | Origin | Sec-Fetch-Site / Mode / Dest | 結果 |
| --- | --- | --- | --- | --- |
| iframe の読み込み `GET /embed/browser?path=docs` | `localhost:8793` | **なし** | same-site / navigate / iframe | 200(Origin が無いので検査を素通り) |
| iframe 内からの `fetch('/api/files?path=docs')` | `localhost:8793` | **なし** | same-origin / cors / empty | 200 |

- **iframe の読み込み(ナビゲーション)には Origin ヘッダーが付かない**ので、いまの Origin の検査は「どのページが枠に入れたか」を見ていない(`Referer: http://localhost:5202/` は付いていた)。埋め込み元を絞る働きをしたのは `frame-ancestors` だけだった。
- iframe 内からの同一オリジンの GET にも Origin は付かず、通った。
- 同一オリジンの POST には Origin が付く(C-7 の `http://app.example.test:5201` の行で、`Origin: http://app.example.test:5201` → 403 `forbidden-origin` を確認)。親が localhost 系でないオリジンのとき、同一オリジン化した UI からの書き込み系の要求は、そのオリジンを `allowedOrigins` へ入れないと 403 になる。

---

## B. 埋め込みスクリプト

### B-6 `<script src="http://localhost:8793/embed.js" data-target="#x">`

**ホスト側の量**(どちらも HTML 2 行。JS は 0 行)

```html
<!-- (a) iframe を差し込む型 -->
<div id="x"></div>
<script src="http://localhost:8793/embed.js" data-target="#x"></script>

<!-- (b) カスタム要素を定義して Shadow DOM へ直接描く型 -->
<div id="x"></div>
<script src="http://localhost:8793/embed.js" data-target="#x" data-mode="element"></script>
<!-- または <filetto-browser></filetto-browser> を自分で置いて、script は data-target なし -->
```

- スクリプトは `document.currentScript.src` から配布元のオリジンを取り、iframe の `src` と API の宛先に使う(ホストが URL を書くのは 1 か所)。
- Filetto 側の量: (a) iframe の差し込み + 高さの追従 + イベントの転送で 14 行、(b) カスタム要素(パンくず・一覧・選択イベント・`part` 属性)で 40 行。
- (a) は 3 ブラウザで、一覧(ルートの 3 行)が描かれ、高さが 150 → 164px へ追従し、`filetto:ready`・`filetto:resize`・`filetto:navigate` の CustomEvent がホストの `#x` へ届いた。
- (b) は 3 ブラウザで、Shadow DOM の中に 3 行が描かれた。API は `http://localhost:8793/api/files` への**別オリジンの fetch**(`Origin: http://localhost:5202` が付き、Filetto は `Access-Control-Allow-Origin` を返す)。

**ホストのページの CSP に要る許可**(ホスト `http://localhost:5202`。3 ブラウザで同じ結果)

| ホストの CSP | (a) iframe 型 | (b) 要素型(`adoptedStyleSheets`) | (b') 要素型(Shadow DOM 内の `<style>` 要素) |
| --- | --- | --- | --- |
| なし | 動く | 動く | — |
| `default-src 'self'` | スクリプトが遮断(`script-src-elem`) | スクリプトが遮断 | — |
| `default-src 'self'; script-src 'self' http://localhost:8793` | スクリプトは動く。**iframe が遮断**(`frame-src`) | スクリプトは動く。**fetch が遮断**(`connect-src`) | — |
| `… ; frame-src http://localhost:8793` | **動く** | — | — |
| `… ; connect-src http://localhost:8793` | — | **動く**(スタイルも当たる。td の余白 6px) | 一覧は描かれるが**スタイルが当たらない**(`style-src-elem` の違反。td の余白 1px) |
| `… ; connect-src http://localhost:8793; style-src 'self' 'unsafe-inline'` | — | — | 動く |

- 要る許可: (a) は `script-src` + `frame-src`。(b) は `script-src` + `connect-src`。(b) でスタイルを `<style>` 要素で入れると、さらに `style-src 'unsafe-inline'`(またはハッシュ・nonce)が要る。**`CSSStyleSheet` + `adoptedStyleSheets` で入れた場合は `style-src` の許可なしで当たった**(3 ブラウザ)。
- (a) のスクリプトは `frame.style.cssText = …` で iframe の見た目を付けているが、`style-src` の違反にはならなかった(CSP = `script+frame` の行。違反 0 件)。
- コンソールの文言(chromium): `Loading the script 'http://localhost:8793/embed.js' violates the following Content Security Policy directive: "default-src 'self'". Note that 'script-src-elem' was not explicitly set, so 'default-src' is used as a fallback.` / `Framing 'http://localhost:8793/' violates … 'frame-src' was not explicitly set …` / `Connecting to 'http://localhost:8793/api/files?path=' violates … 'connect-src' was not explicitly set …`。firefox・webkit の文言は `results/b-script.json`。
- nonce + `'strict-dynamic'` の構成、Trusted Types、SRI は測っていない。

**版がサーバーと一致するか**(chromium。8794 を版つきで立て直して測った。`/embed.js` は版の文字列を埋め込んで返し、ETag を付ける)

| `/embed.js` の `Cache-Control` | サーバー 1.0.0 で初回 | 1.0.0 のまま再訪 | **サーバーを 1.0.1 へ上げて再訪** |
| --- | --- | --- | --- |
| `no-cache`(+ ETag) | スクリプト 1.0.0(200) | 1.0.0(サーバーへ問い合わせて **304**) | スクリプト **1.0.1** = サーバー 1.0.1(200)。**一致** |
| `max-age=3600` | スクリプト 1.0.0(200) | 1.0.0(サーバーへ要求が届かない) | スクリプト **1.0.0** ≠ サーバー 1.0.1(サーバーへ要求が届かない)。**不一致** |

- 「サーバーが配るから版が必ず一致する」は、**毎回の再検証(`no-cache` + ETag)を付けた場合に成り立った**。`max-age` を付けると、サーバーを上げた後も古いスクリプトがキャッシュから使われた。
- (a) iframe 型では、スクリプトが古くても中のページ(`/embed/browser`。今回は `no-cache`)は新しい版になる。スクリプトと中のページの版がずれた場合の挙動(メッセージの契約の互換)は測っていない。
- firefox・webkit での版の実測はしていない。

---

## C. 逆プロキシ(同一オリジン)

### C-7 Vite の `server.proxy` と Node の素の http プロキシ

```js
// vite.config.js(5 行)
proxy: {
  '^/filetto/':      { target: 'http://127.0.0.1:8793', rewrite: (p) => p.slice('/filetto'.length) },                       // Host は来たまま
  '^/filetto-co/':   { target: 'http://127.0.0.1:8793', changeOrigin: true, rewrite: (p) => p.slice('/filetto-co'.length) }, // Host を転送先へ
  '^/filetto-base/': { target: 'http://127.0.0.1:8794' },                                                                    // 接頭辞を外さない
},
```

Node の素の http プロキシは `hosts.mjs` の 12 行(`http.request` + `pipe`)。Caddy・nginx・`http-proxy` パッケージは使っていない。

**Host の検査がプロキシ経由でどう働くか**(生の HTTP 要求で Host・Origin を付け替えて測った。`results/c-proxy.json` の `matrix`。Vite と Node のプロキシで結果は同じ)

| 利用者がホストアプリを開いた名前(Host) | Origin | changeOrigin なし(Host そのまま) | changeOrigin あり(Host を転送先へ) |
| --- | --- | --- | --- |
| `localhost:5201` | なし | 200(Filetto が受けた Host = `localhost:5201`) | 200(受けた Host = `127.0.0.1:8793`) |
| `127.0.0.1:5201` | なし | 200 | 200 |
| `app.example.test:5201` | なし | **403 `forbidden-host`** | 200 |
| `192.168.1.10:5201` | なし | **403 `forbidden-host`** | 200 |
| `localhost:5201` | `http://localhost:5201` | 200 | 200 |
| `app.example.test:5201` | `http://app.example.test:5201` | **403 `forbidden-host`** | **403 `forbidden-origin`** |
| `localhost:5201` | `https://app.example.com` | **403 `forbidden-origin`** | **403 `forbidden-origin`** |

- **403 になる条件**: (1) `changeOrigin` なしで、利用者がホストアプリを `localhost`・`127.0.0.1`・`[::1]` 以外の名前(LAN の IP・独自のホスト名)で開いたとき → `forbidden-host`。(2) `changeOrigin` の有無に依らず、Origin ヘッダーが付き、それが localhost 系でも `allowedOrigins` でもないとき → `forbidden-origin`。
- `changeOrigin: true` にすると Host は常に `127.0.0.1:8793` になり、**Filetto の Host の検査は、利用者がどの名前で開いても通る**(検査の対象がプロキシの書いた値になる)。
- Vite の既定は `X-Forwarded-Host` を付けない(Filetto が受けた要求に無かった)。自作の Node プロキシでは付けた。いまの Filetto は `X-Forwarded-*` を見ていない。
- Vite 自身にも Host の検査があり、`app.example.test` で開くには `server.allowedHosts` へ足す必要があった(足さない場合の応答は測っていない)。

**ブラウザでの動作**(親 `http://localhost:5201`。3 ブラウザで同じ)

| 構成 | 一覧 | Filetto が受けた要求 |
| --- | --- | --- |
| `/filetto/embed/browser`(接頭辞を外す。UI は相対 URL) | 42 行 | `GET /embed/browser` と `GET /api/files`。Host=`localhost:5201`、**Origin なし**、Sec-Fetch-Site=`same-origin` |
| `/filetto-co/embed/browser`(changeOrigin あり) | 42 行 | 同上。Host=`127.0.0.1:8793` |
| `/filetto-base/embed/browser`(接頭辞を外さない。8794 は Hono の `route('/filetto-base', app)` で載せた) | 42 行 | `GET /filetto-base/embed/browser` と `GET /filetto-base/api/files` |
| Node 5203 `/filetto/embed/browser`(相対 URL の UI) | 42 行 | — |
| Node 5203 `/filetto/embed/browser?abs=1`(**絶対パス `/api/files` を使う UI**) | **0 行**。子の表示は `Error: HTTP 404` | 要求はホストアプリのルート(`/api/files`)へ行き、Filetto へ届かない |

- 同一オリジンなので、CORS のヘッダーも Origin ヘッダーも登場しなかった(GET の場合)。
- **サブパス配下で UI と API が動くために Filetto 側に要ったもの**: UI のページが API と資産を**相対 URL**で引くこと(今回は `new URL('../api/files', location.href)`)。これを満たせば、プロキシが接頭辞を外す構成では**サーバー側のベースパスの設定なしで動いた**。プロキシが接頭辞を外さない構成では、サーバーがその接頭辞の下に経路を持つこと(ベースパスの設定)が要った。絶対パスを使う UI は、サブパス配下で 404 になった。
- 親を `http://app.example.test:5201` で開いた場合(chromium。`--host-resolver-rules` で名前解決だけを差し替えた):
  - `/filetto/`(changeOrigin なし): iframe の中身は `{"error":{"code":"forbidden-host",…}}`、同一オリジンの GET・POST とも 403 `forbidden-host`。
  - `/filetto-co/`(changeOrigin あり): 一覧 42 行、GET は 200。**同一オリジンの POST は `Origin: http://app.example.test:5201` が付き 403 `forbidden-origin`**。
- 同一オリジンにすると、ホストから iframe の中へ届く(3 ブラウザ): `contentDocument` が取れ、ホストが `<style>` を差し込んで偶数行の背景が `rgb(240,240,255)` になり、ホストのクラス `.bg-red-500` を付けた要素の背景が `rgb(239,68,68)` になり、**React の `createPortal` で行の名前のセル 3 個をホストのコンポーネント(`<Row>`)へ差し替えられた**。差し替えは子の DOM 構造(`tbody tr[data-path] td:first-child`)へ直接依存し、子が再描画するたびに `MutationObserver` で張り直す自作が要った。
  - webkit では、React の効果が走る前に iframe の `load` が済んでいて最初は差し替えが動かなかった(`readyState === 'complete'` の確認を足して解消)。
- SSE・大きなファイルのダウンロード・Range 要求・WebSocket がプロキシを通るかは測っていない(いまの API に該当の経路が無い)。Next.js の `rewrites`、Caddy、nginx は測っていない。

---

## D. 別オリジンの接続の制約

### D-8 `https://localhost:5443`(自己署名)のホストページ → `http://localhost:8793`

Playwright は `ignoreHTTPSErrors: true`。ページは `isSecureContext === true`(3 ブラウザ)。`https://localhost:5443` は Filetto の `allowedOrigins` へ登録済み。

| 操作 | chromium 161 | firefox 162 | webkit 27.2(Playwright ビルド) |
| --- | --- | --- | --- |
| (a) `fetch('http://localhost:8793/api/health')` | **通る**(200) | **通る**(200) | **遮断** |
| (b) `fetch('http://127.0.0.1:8793/api/health')` | **通る** | **通る** | **遮断** |
| (c) `<iframe src="http://localhost:8793/embed/browser">`(中の同一オリジン fetch を含む) | **通る**(42 行) | **通る**(42 行) | **遮断**(0 行) |
| (c') 同、`http://127.0.0.1:8793` | **通る** | **通る** | **遮断** |
| (d) `<script src="http://localhost:8793/embed.js">` | **通る**(onload) | **通る**(onload) | **遮断**(onerror) |
| (d') 同、`http://127.0.0.1:8793` | **通る** | **通る** | **遮断** |

- chromium・firefox はコンソールの警告・エラーなし。
- webkit のコンソール:
  - fetch: `[blocked] The page at https://localhost:5443/blank.html requested insecure content from http://localhost:8793/api/health. This content was blocked and must`(Playwright が受け取った文言はここで改行して終わっている。続きは取れていない)、`Not allowed to request resource`、`Fetch API cannot load http://localhost:8793/api/health due to access control checks.`。JS へは `TypeError: Load failed`。
  - iframe・script: 同じ `[blocked] … requested insecure content from …` の警告だけ。iframe は空のまま、script は `onerror`。
- `localhost` と `127.0.0.1` の差は、3 ブラウザとも無かった。
- **この実測は loopback 発(`https://localhost:5443` = 127.0.0.1)なので、Local Network Access の許可プロンプトは再現できていない**(仕様上、loopback 発の要求は検査の対象外)。再現には公開アドレスから配る https のページが要る。
- **webkit の結果は Playwright の Windows 用ビルドのものであり、Safari の実機と同一とは限らない**。

**補足: chromium の試験用スイッチで「公開アドレスのページ」を模した場合**(`--ip-address-space-overrides=127.0.0.1:5443=public`。実際の許可プロンプトの UI は見ていない。headless ではプロンプトを出せない)

| 状態 | `navigator.permissions.query` | (a)(b) fetch | (c)(c') iframe | (d)(d') script |
| --- | --- | --- | --- | --- |
| 権限に答えていない | `local-network-access`・`loopback-network`・`local-network` とも `prompt` | 遮断 | 遮断 | 遮断 |
| `context.grantPermissions(['local-network-access'])` で許可 | 3 つとも `granted` | 通る | 通る(42 行) | 通る |

- 遮断時のコンソール(chromium):
  - fetch・script: `Access to fetch at 'http://localhost:8793/api/health' from origin 'https://localhost:5443' has been blocked by CORS policy: Permission was denied for this request to access the `loopback` address space.`(要求は `net::ERR_FAILED`)。**文言は「CORS policy」で始まる**。
  - iframe: コンソールには出ず、要求の失敗 `net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`。
- 許可した状態では、`allow="loopback-network"` を付けていない iframe(`http://localhost:8793`)の中の同一オリジンの fetch も通った。
- firefox の Local Network Access は同種のスイッチが見つからず、測っていない。

### D-9 CORS と Cookie

**CORS の応答**(生の HTTP 要求。`results/d-cors-cookie.json` の `rawCors`)

| 要求 | 状態 | CORS のヘッダー |
| --- | --- | --- |
| GET、`Origin: http://localhost:5201` | 200 | `Access-Control-Allow-Origin: http://localhost:5201`、`Vary: Origin` |
| GET、`Origin: https://localhost:5443`(`allowedOrigins` に登録) | 200 | `Access-Control-Allow-Origin: https://localhost:5443`、`Vary: Origin` |
| GET、`Origin: https://app.example.com`(未登録) | **403 `forbidden-origin`** | なし |
| GET、`Origin: null` | **403 `forbidden-origin`** | なし |
| GET、Origin なし | 200 | なし |
| OPTIONS(プリフライト。`Access-Control-Request-Headers: authorization`)、`Origin: http://localhost:5201` | 204 | `Access-Control-Allow-Origin: http://localhost:5201`、`Access-Control-Allow-Methods: GET, OPTIONS`、`Access-Control-Allow-Headers: authorization`(要求の値をそのまま返す)、`Vary: Origin` |
| OPTIONS、`Origin: https://app.example.com`(未登録) | **403** | なし |
| OPTIONS(`Access-Control-Request-Method: DELETE`)、`Origin: http://localhost:5201` | 204 | `Access-Control-Allow-Methods: GET, OPTIONS`(DELETE は入らない) |

- `Access-Control-Max-Age`・`Access-Control-Allow-Credentials`・`Access-Control-Expose-Headers` は返らない。
- `Origin: null`(sandbox を付けて `allow-same-origin` を外した iframe の中などが送る値)は 403 になる。

**ブラウザから**(3 ブラウザ)

| 操作 | chromium | firefox | webkit |
| --- | --- | --- | --- |
| `http://localhost:5201` → `fetch('/api/health')` | 通る(200) | 通る | 通る |
| `http://localhost:5201` → `fetch('/api/files', {headers:{Authorization}})` | 通る。Filetto は `OPTIONS → 204`、`GET → 200` の順に受けた | 同じ | 同じ |
| `http://localhost:5201` → `fetch('/api/health', {credentials:'include'})` | **失敗** | **失敗** | **失敗** |
| 未登録のオリジンのページ → `fetch('/api/health')` | 失敗(下記) | 失敗。Filetto は 403 を返した | 失敗。Filetto は 403 を返した |

- http のホスト(`http://localhost:5201`)からは、CORS のヘッダーだけで通った(mixed content・許可プロンプトなし)。
- `credentials: 'include'` が失敗した理由(コンソール): chromium `…blocked by CORS policy: The value of the 'Access-Control-Allow-Credentials' header in the response is '' which must be 'true' when the request's credentials mode is 'include'.` / webkit `Credentials flag is true, but Access-Control-Allow-Credentials is not "true".` / firefox はコンソールへの出力なし(`TypeError: NetworkError when attempting to fetch resource.`)。**いまの app.ts は `Access-Control-Allow-Credentials` を返さないので、Cookie つきの別オリジンの fetch は 3 ブラウザとも失敗する。**
- 未登録のオリジン:
  - firefox・webkit(`page.route` でページだけを `http://app.example.test/` として差し替え、fetch は実際に送った): Filetto が 403 を返し、コンソールは firefox `Cross-Origin Request Blocked: … (Reason: CORS header ‘Access-Control-Allow-Origin’ missing). Status code: 403.` / webkit `Origin http://app.example.test is not allowed by Access-Control-Allow-Origin. Status code: 403`。
  - chromium(同じ差し替え): **要求が Filetto へ届く前に落ちた**。コンソール `…blocked by CORS policy: The request client is not a secure context and the resource is in more-private address space `loopback`.`。差し替えたページは loopback 発と見なされず、http(非 secure context)から loopback への要求として Local Network Access の検査で落ちた。
  - chromium(`--host-resolver-rules` で `app.example.test` を 127.0.0.1 へ向け、実ページを loopback から配った。`results/d9-extra.json`): Filetto が 403(`origin=http://app.example.test:5202`)を返し、コンソール `…blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource.`。
- 許可していない Origin のとき、JS から見えるのは 3 ブラウザとも `TypeError`(403 の本文 `forbidden-origin` は読めない)。

**Cookie**(`http://localhost:8793` が 4 種を設定: `fl_lax`(`SameSite=Lax`)、`fl_none`(`SameSite=None; Secure`)、`fl_part`(`SameSite=None; Secure; Partitioned`)、`fl_bare`(属性なし)。実測用の経路は `Access-Control-Allow-Credentials: true` を返す。セルは、その要求に付いた Cookie の名前)

Playwright の既定の設定:

| 親のオリジン | 経路 | chromium | firefox | webkit |
| --- | --- | --- | --- | --- |
| `http://localhost:5202`(同一サイト) | 直接のタブで設定 → 別オリジンの fetch(`credentials:'include'`) | bare lax none part | bare lax none part | bare lax |
| 〃 | 直接のタブで設定 → iframe の読み込み / iframe 内の fetch | bare lax none part | bare lax none part | bare lax |
| `http://127.0.0.1:5202`(別サイト) | 別オリジンの fetch の応答で設定 → 次の fetch | none part | bare none part | **(なし)** |
| 〃 | 直接のタブで設定 → 別オリジンの fetch | none | bare none part | bare |
| 〃 | 直接のタブで設定 → iframe の読み込み / iframe 内の fetch | none | bare none part | bare |
| `https://localhost:5443`(スキームが違う) | 別オリジンの fetch の応答で設定 → 次の fetch | none part | bare lax none part | 失敗(D-8 の遮断) |
| 〃 | 直接のタブで設定 → 別オリジンの fetch | none | bare lax none part | 失敗 |
| 〃 | 直接のタブで設定 → iframe の読み込み / iframe 内の fetch | none | bare lax none part | 読み込めず |

出荷時に近づけた設定(chromium: ストレージの分割を有効 / firefox: `cookieBehavior=5`)で変わった行:

| 親のオリジン | 経路 | chromium | firefox |
| --- | --- | --- | --- |
| `http://127.0.0.1:5202`(別サイト) | 別オリジンの fetch の応答で設定 → 次の fetch | none part(変わらず) | bare none part |
| 〃 | 別オリジンの fetch の応答で設定 → **直接開いたタブ**に付くか | none(`fl_part` は付かない) | **(なし)** |
| 〃 | 直接のタブで設定 → 別オリジンの fetch / iframe の読み込み / iframe 内の fetch | none(変わらず) | **(なし)** |
| `https://localhost:5443` | 全経路 | none(変わらず) | bare lax none part(変わらず) |

読み取れた事実:

- **`SameSite=Lax` の Cookie**: 親が Filetto と同一サイト(`http://localhost:*`)なら、別オリジンの fetch にも iframe にも付いた(3 ブラウザ)。親が別サイト(`http://127.0.0.1:*`)では付かなかった(3 ブラウザ)。親が `https://localhost:5443` のとき、chromium では付かず、**firefox では付いた**(firefox は https と http の localhost を同一サイトとして扱った)。
- **`SameSite=None; Secure` の Cookie**: chromium と firefox は `http://localhost` が設定した `Secure` の Cookie を保存し、別サイトの親からの fetch(`credentials:'include'`)と iframe に付けた。**webkit(Playwright ビルド)は `http://localhost` の `Secure` の Cookie を一切保存しなかった**(`fl_none`・`fl_part` はどの行にも現れない)。
- **firefox の `cookieBehavior=5`(Total Cookie Protection 相当)**: 別サイトの親の中では Cookie の入れ物が分かれた。直接のタブで設定した Cookie は、別サイトの親からの fetch・iframe に**1 つも付かなかった**。別オリジンの fetch の応答で設定した Cookie は、同じ親からの次の fetch には付いたが、直接開いたタブには付かなかった。親が同一サイトのときは分かれなかった。
- chromium では、別サイトの文脈で設定した `Partitioned` の Cookie(`fl_part`)は、その親からの fetch にだけ付き、直接のタブには付かなかった。直接のタブで設定した `fl_part` は、別サイトの親からの要求に付かなかった。
- webkit(Playwright ビルド)は、別サイトの親で、直接のタブが設定した属性なしの Cookie(`fl_bare`)を fetch・iframe に付けた。別オリジンの fetch の応答での設定は保存されなかった。**Safari の実機(ITP)での挙動は未確認**。
- 属性なしの Cookie(`fl_bare`)は、別サイトの親から、chromium では付かず、firefox と webkit では付いた。
- Storage Access API(`document.requestStorageAccess()`)、chromium のシークレットモード(第三者 Cookie を既定で遮断)は測っていない。

### 10. Playwright のスクリプトの所在

| 項目 | スクリプト | 結果 |
| --- | --- | --- |
| A-1〜A-5 | `tests/a-iframe.mjs`、`tests/a1-react.mjs`、`tests/a4-extra.mjs` | `results/a-iframe.json`、`a1-react.json`、`a4-extra.json`、`a4-*.png` |
| B-6 | `tests/b-script.mjs` | `results/b-script.json` |
| C-7 | `tests/c-proxy.mjs` | `results/c-proxy.json` |
| D-8 | `tests/d-mixed.mjs` | `results/d-mixed.json` |
| D-9 | `tests/d-cors-cookie.mjs`、`tests/d9-extra.mjs` | `results/d-cors-cookie.json`、`d9-extra.json` |
| 実装量 | `tests/count-lines.mjs` | `results/line-counts.json` |

---

## Filetto のサーバー側に足す必要が分かった設定の一覧

実測で「これが無いと動かなかった/これを足したら動いた」もの。採否の判断は含まない。

| # | 足したもの・要ったもの | どの方式で | 根拠 |
| --- | --- | --- | --- |
| 1 | UI のページ(`/embed/browser`)と埋め込みスクリプト(`/embed.js`)を配る経路 | A・B | いまの app.ts は API だけ |
| 2 | `Content-Security-Policy: frame-ancestors <許す親のオリジン>` を UI のページへ付ける設定。いまはヘッダーが無く、どのオリジンからも枠に入れられる。ホスト名とポートまで一致を見る | A・B(a) | A-5 |
| 3 | iframe の読み込みには Origin が付かないので、いまの Origin の検査は埋め込み元を絞らない(絞ったのは #2 だけ) | A・B(a) | A-5 |
| 4 | 子が受ける親のオリジンの許可リスト(今回は `allowedOrigins` をページへ埋め込んだ)と、postMessage の契約(`ready`・`config`・`navigate`・`resize`・`select`) | A・B(a) | A-1 |
| 5 | テーマの受け口(CSS 変数の一覧)、文言の表、パンくずの表示の切り替え。子が用意した口だけがカスタマイズできた | A | A-3 |
| 6 | `/embed.js` の `Cache-Control: no-cache` + ETag(版の一致が成り立った条件) | B | B-6 |
| 7 | 利用者のオリジンを `allowedOrigins` へ登録(localhost 系以外。https のホストを含む)。未登録は 403 | B(b)・D | D-9 |
| 8 | `Access-Control-Allow-Credentials: true`(Cookie つきの別オリジンの fetch をする場合。いまは返さず、3 ブラウザで失敗) | B(b)・D | D-9 |
| 9 | プリフライトの `Access-Control-Allow-Methods` はいま `GET, OPTIONS` だけ。`Access-Control-Max-Age` は返らない | B(b)・D | D-9 |
| 10 | UI のページが API・資産を相対 URL で引くこと(サブパス配下で動く条件)。プロキシが接頭辞を外さない構成では、サーバー側のベースパスの設定 | C | C-7 |
| 11 | プロキシが Host を書き換えない(`changeOrigin` なし)構成で、利用者がホストアプリを localhost 以外の名前で開くなら、その名前を `allowedHosts` へ登録(未登録は 403 `forbidden-host`) | C | C-7 |
| 12 | 同一オリジン化しても、書き込み系(POST など)には Origin が付く。親が localhost 系でないなら `allowedOrigins` への登録が要る(未登録は 403 `forbidden-origin`) | C | C-7 |
| 13 | ホスト側(利用者)に要る CSP の許可の案内: iframe 型 = `script-src` + `frame-src`、要素型 = `script-src` + `connect-src`(スタイルを `adoptedStyleSheets` で入れる場合) | B | B-6 |

## 測れなかったこと・試して合わなかったこと

- **Local Network Access の実際の許可プロンプト**(公開アドレスの https ページ → loopback)。loopback 発では対象外のため再現できない。chromium の試験用スイッチで「権限なし → 遮断」「権限あり → 通過」と遮断時の文言までは確かめた。プロンプトの文言・UI、プライベートウィンドウでの記憶、firefox の Local Network Access、社内アドレス(local)→ loopback は測っていない。
- **Safari の実機**。webkit の列はすべて Playwright の Windows 用ビルド。mixed content の遮断は机上調査(WebKit Bug 171934)と同じ向きの結果だったが、Cookie(ITP)・ストレージの分割・`Secure` Cookie の localhost 例外は実機と違いうる。
- Playwright の既定がストレージの分割(chromium)と Cookie の分割(firefox)を無効にしていたため、最初の実測では localStorage が「分かれない」と出た。設定を出荷時へ近づけて測り直した。webkit は切り替えが無く、分割の有無は未確認。
- chromium で Playwright の `colorScheme` のエミュレーションを使うと、iframe 要素の `color-scheme` が子へ伝わらないように見えた。エミュレーションを外して測り直した。
- `page.route` で差し替えたページは、chromium では loopback 発と見なされず Local Network Access の検査に掛かった。未登録のオリジンの 403 は `--host-resolver-rules` で測り直した(firefox・webkit は差し替えのままで 403 を確認)。
- 既にあったブラウザ(chromium-1259・firefox-1497・webkit-2336)に合う playwright の版は無く、1.66.1 用のブラウザを入れ直した。
- 高さの調整の「ちらつき」は、高さの変化の回数・時刻と chromium の Layout Shift の値だけ。録画やフレーム単位の計測、open-iframe-resizer との比較、仮想スクロールとの相性は測っていない。
- 本物の Tailwind のビルドは使っていない(同名のクラスをホストのグローバル CSS へ書いて代用)。
- iframe のドラッグ&ドロップ、親の Escape・フォーカストラップの連携、`sandbox` 属性つきの iframe(`Origin: null` が 403 になることだけ生の要求で確認)、`credentialless` iframe、透過背景、IndexedDB・Cache API の分割、Storage Access API は測っていない。
- 逆プロキシ経由の SSE・Range 要求・大きなファイル・WebSocket、Next.js の `rewrites`・Caddy・nginx は測っていない。
- 埋め込みスクリプトの nonce + `'strict-dynamic'`・SRI・Trusted Types、firefox・webkit での版の一致は測っていない。
- LAN の IP(`http://192.168.x.x:8793`)や `.local` で Filetto を待ち受けさせた場合の mixed content は測っていない(Filetto は 127.0.0.1 だけを待ち受ける。Host ヘッダーの付け替えによる 403 だけ確認)。
