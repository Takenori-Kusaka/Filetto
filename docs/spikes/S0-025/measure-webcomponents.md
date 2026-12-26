# S0-025 実測: Web Components(カスタム要素)方式

実施日: 2026-12-26。作業ディレクトリ: `s0025/wc/`(以下のパスはすべてここからの相対)。
この文書は動かして確かめた事実だけを書く。推測・未確認は「未確認」と明記する。結論・推奨は書かない。

## 0. 環境

| 項目 | 版 |
| --- | --- |
| Node.js / npm | v26.13.0 / 11.20.0(Windows 11) |
| svelte / @sveltejs/vite-plugin-svelte | 5.63.0 / 7.4.0 |
| lit | 3.3.3 |
| vite | 8.4.6(ライブラリモード、`minify: true`、`target: es2022`) |
| react / react-dom / @types/react | 19.3.1 / 19.3.1 / 19.3.4 |
| @vitejs/plugin-react | 6.4.0 |
| typescript | 7.1.2 |
| tailwindcss / @tailwindcss/vite | 4.3.5 / 4.3.5 |
| playwright | 1.66.1 |
| Playwright のブラウザ | Chromium 161.0.8219.4 / Firefox 162.0.1 / WebKit 27.2 |

- 既存のブラウザ(chromium-1259・firefox-1497・webkit-2336)に 3 つとも合う Playwright の版は無かった(1.66.0 は chromium-1259 / firefox-1586 / webkit-2405)。1.66.1 を入れ、`npx playwright install chromium firefox webkit` で chromium-1260・firefox-1589・webkit-2413 を取得した。
- **WebKit は Playwright が配る Windows 向けビルドで、Safari そのものではない**(macOS / iOS の Safari・VoiceOver では確かめていない)。Chromium も Chrome の安定版ではなく Playwright 同梱の 161。
- Filetto のサーバーは `s0025/harness/serve.mjs` を `PORT=8791` で起動。ホストは別オリジン(`http://localhost:5181`〜`5185`)。

## 1. 作ったものの構成

```
shared/core.js              文言(ja/en)・fetch・パンくず・part 名の計算(Svelte 版と Lit 版で共有)
svelte/FilettoBrowser.svelte  Svelte 5 customElement 版(126 行)。RowDefault.svelte は入れ子の通常コンポーネント
svelte/FilettoPreview.svelte  2 種類目の要素(大きさの比較用)
svelte/OnPropTest.svelte, NestTest.svelte, HostApp.svelte, prebuilt-src/  Svelte 固有の検査用
lit/filetto-browser.js      Lit 版(122 行)+ lit/styles.js(CSS)、lit/filetto-preview.js
build.mjs                   全バンドルを www/dist へ出し、raw/gzip/brotli を出す
precompile.mjs              「別パッケージで事前コンパイルされた子」を作る(svelte/compiler を直接呼ぶ)
static.mjs                  静的サーバー(PORT / ROOT / CSP=1 / CSP_STYLE_EXTRA)
www/plain/                  素の HTML のホスト(min-*.html = 最小の組み込み、t.html + t.js = 検査用)
react-host/                 React 19 + Vite + TypeScript + Tailwind v4 のホスト(ビルド先 www-react/)
test.mjs                    Playwright の検査(67 項目 × 3 ブラウザ)。結果は results/<browser>.json
compare.mjs / csp-hash.mjs / adhoc-shadow.mjs   補助
```

部品 `<filetto-browser>` の公開面(Svelte 版と Lit 版で同じ):

| 種類 | 名前 |
| --- | --- |
| 属性 | `base-url` `path` `locale`(ja/en) `hide-breadcrumb` `row-class` `row-slots` `list-label` `list-labelledby` |
| プロパティだけ | `labels`(オブジェクト) `renderRow`(関数 `(entry, container) => void \| cleanup`) `adoptStyles`(`CSSStyleSheet[]`。Shadow DOM 版だけ) |
| メソッド | `refresh()` |
| イベント(`bubbles` + `composed`) | `filetto-select`(detail = エントリ) `filetto-navigate` `filetto-load` `filetto-error` |
| CSS 変数 | `--filetto-color-fg/bg/accent/border/hover/selected/muted` `--filetto-row-padding-x/y` `--filetto-font-family` |
| part | `root` `breadcrumb` `crumb` `toolbar` `filter` `reload` `list` `row` `row-odd` `row-even` `row-first` `row-last` `row-file` `row-directory` `row-selected` `row-button` `status` `error` |
| slot(Shadow DOM 版だけ) | `toolbar`、`row:<エントリの path>`(`row-slots` 属性があるとき、行ごとに名前つきスロットを出す) |

バンドルは 4 種を同じタグ名 `filetto-browser` で作った: `svelte-shadow` / `lit-shadow` / `svelte-light`(`shadow: "none"`)/ `lit-light`(`createRenderRoot() { return this }`)。
ライト DOM 版の CSS: Svelte は自動(スコープ用クラス `svelte-<hash>` つきで `document.head` の `<style>` へ)、Lit は `static styles` が効かないので、自分で `filetto-browser ` を前置したセレクタの `CSSStyleSheet` を `document.adoptedStyleSheets` へ 1 回だけ足す実装にした。

## 2. 再現の手順

```bash
cd s0025/wc
npm install
npx playwright install chromium firefox webkit
node precompile.mjs                       # 事前コンパイルの子
node build.mjs                            # www/dist/*.js と大きさの表(results-sizes.json)
(cd react-host && npx tsc --noEmit -p . && npx vite build)   # www-react/
# サーバー(5 つのホストのオリジンを許可)
PORT=8791 ALLOWED_ORIGINS=http://localhost:5181,http://localhost:5182,http://localhost:5183,http://localhost:5184,http://localhost:5185 node ../harness/serve.mjs &
PORT=5181 ROOT=www node static.mjs &                  # 素の HTML
PORT=5182 ROOT=www-react node static.mjs &            # React
PORT=5183 ROOT=www CSP=1 node static.mjs &            # 素の HTML + CSP
PORT=5184 ROOT=www-react CSP=1 node static.mjs &      # React + CSP
PORT=5185 ROOT=www CSP=1 CSP_STYLE_EXTRA="$(node csp-hash.mjs)" node static.mjs &   # CSP + <style> のハッシュ
node test.mjs                             # 3 ブラウザ。ONLY='^5\.' のように正規表現で絞れる
node compare.mjs                          # ブラウザ間で値が違う項目を出す
```

CSP のヘッダー(5183・5184): `default-src 'none'; script-src 'self'; style-src 'self'; connect-src http://localhost:8791; img-src 'self' data:`

起動したプロセス(8791・5181〜5185)は検査の後にすべて止めた(LISTEN が 0 であることを確認)。

検査は 3 ブラウザとも 67 項目すべて実行でき、スクリプト上の失敗(例外・タイムアウト)は最終の実行では 0 件。以下、特記の無い結果は **3 ブラウザで同じ**。

---

## 結果 1. ホスト側が書く量

### 1-a. 素の HTML(ビルドなし)

`www/plain/min-svelte-shadow.html`(全 10 行。`min-lit-shadow.html` などは `src` だけが違う):

```html
<!doctype html>
<meta charset="utf-8">
<script src="/dist/svelte-shadow.js"></script>
<filetto-browser id="fb" base-url="http://localhost:8791" path="docs"></filetto-browser>
<pre id="out"></pre>
<script>
  document.getElementById('fb').addEventListener('filetto-select', (e) => {
    document.getElementById('out').textContent = JSON.stringify(e.detail);
  });
</script>
```

- 組み込みに要る行: **script 1 行 + 要素 1 行**。イベントを受けるのに 3 行。
- 4 種のバンドルすべてで確認できたこと: 一覧 42 行の表示、日本語名(`仕様書.md`)の表示、ディレクトリのクリックで移動、パンくず(`ルート / docs / sub`)、ファイルのクリックで `filetto-select`(detail にエントリ全体)、エラー表示(400 → `エラー: outside-root …`、404 → `エラー: not-found …`)、読み込み中の表示(`読み込み中…`)。

### 1-b. React 19 + Vite(TypeScript)

組み込み(`react-host/src/App.tsx` の `Basic`。JSX は 1 行):

```tsx
const [sel, setSel] = useState<FilettoEntry | null>(null);
<filetto-browser base-url={API} path="docs" labels={{ reload: 'Reload!' }} onfiletto-select={(e) => setSel(e.detail)} />
```

| 渡すもの | React 19 での書き方 | 測った挙動 |
| --- | --- | --- |
| 文字列の属性 | `base-url="…"` | 属性として設定される |
| オブジェクト | `labels={{ reload: 'Reload!' }}` | **プロパティへ代入**(`getAttribute('labels')` は `null`、`el.labels` はオブジェクト。再読み込みボタンの文言が `Reload!`) |
| 関数 | `renderRow={fn}` | プロパティへ代入(行が差し替わる。結果 3-iii) |
| 独自イベント | `onfiletto-select={(e) => …}` | `filetto-select` のリスナとして登録され、`e.detail` を受け取れた(ハイフンつきの名前のまま書ける) |
| 真偽の属性 | `row-slots`(値なし) | 属性として設定される |

型(`react-host/src/filetto.d.ts`、**手書きで 28 行**。うち `declare module 'react' { namespace JSX { interface IntrinsicElements { … } } }` の骨組みが 6 行、`filetto-browser` の props の型が 9 行、エントリ・文言・要素の型が 9 行):

- 宣言なしで `<filetto-browser …/>` を書くと `tsc` が失敗する: `error TS2339: Property 'filetto-browser' does not exist on type 'JSX.IntrinsicElements'.`
- 宣言ありで `tsc --noEmit` は成功(`e.detail` が `FilettoEntry` に型づけされる)。
- イベントの型は `'onfiletto-select'?: (e: CustomEvent<FilettoEntry>) => void` のように、イベント 1 つにつき 1 行を手で書いた。

**要素の定義が React の最初の描画より後になる場合**(`?late=1`: 描画の 300 ms 後にバンドルを読む):

| | 測った挙動 |
| --- | --- |
| 共通 | React は未定義の要素へオブジェクトを**属性 `labels="[object Object]"`** として設定する(`getAttributeNames()` = `base-url, path, labels`) |
| Svelte 版(`labels: { type: 'Object' }` と宣言) | アップグレード時に属性を `JSON.parse` し、**例外 `"[object Object]" is not valid JSON`(2 回)で要素が何も描かない**(一覧が出ない) |
| Lit 版(`labels: { attribute: false }` と宣言) | 一覧は描かれるが、**`labels` は失われる**(文言は既定の `再読み込み` のまま)。`filetto-select` は届く |

### 1-c. `on` で始まるプロパティ(結果 9 に詳細)

React 19 で `onpick={fn}` と書くと、関数はプロパティへ入らず `pick` イベントのリスナになる(要素の中の `typeof onpick` は `undefined`)。`picker={fn}` はプロパティへ入る。

## 結果 2. 配布物の大きさ

Vite 8 のライブラリモード(IIFE、minify、production)。依存(Svelte / Lit のランタイム)を含む 1 ファイル。

| バンドル | raw (bytes) | gzip -9 | brotli -11 |
| --- | ---: | ---: | ---: |
| Svelte: 最小の要素(`<p>hello {name}</p>` だけ) | 37,040 | 14,337 | 13,146 |
| **Svelte: `filetto-browser` 1 個**(Shadow DOM) | **66,784** | **25,259** | 22,941 |
| Svelte: 同 ライト DOM | 66,770 | 25,257 | 22,919 |
| Svelte: 2 種類(`filetto-browser` + `filetto-preview`) | 68,492 | 25,685 | 23,306 |
| Lit: 最小の要素 | 15,062 | 5,782 | 5,229 |
| **Lit: `filetto-browser` 1 個**(Shadow DOM) | **24,004** | **9,017** | 7,984 |
| Lit: 同 ライト DOM | 24,029 | 9,008 | 8,008 |
| Lit: 2 種類 | 24,983 | 9,276 | 8,233 |

- 2 種類目の要素を足したときの増え方: Svelte **+1,708 bytes raw / +426 gzip**、Lit **+979 raw / +259 gzip**。
- 最小の要素から `filetto-browser` までの増え方: Svelte +29,744 raw / +10,922 gzip、Lit +8,942 raw / +3,235 gzip。部品のソースは Svelte 126+12 行、Lit 122+30 行で、ロジック(`shared/core.js`)は同じものを両方へ含めている。
- Svelte 版の増分の内訳(どの機能がランタイムのどの部分を引き込むか。`<svelte:element>`・`bind:value`・キーつき `{#each}` などを使っている)は**未測定**。
- 参考: React のホスト自体は 230.87 kB raw / 71.88 kB gzip(React 19 + アプリ)、Tailwind の CSS は 9.81 kB / 2.50 kB gzip。
- ES モジュール形式の `svelte-noreg.js` は 93,803 bytes だが、Vite のライブラリモードは ES 形式で空白を詰めないので、上の表と比べられない。

## 結果 3. カスタマイズの範囲

「できた」= ホスト側のコードだけで実現し、Playwright で computed style・DOM・イベントを確かめた。3 ブラウザで同じ。

| 要求 | Shadow DOM 版(Svelte / Lit 同じ) | ライト DOM 版(Svelte / Lit 同じ) |
| --- | --- | --- |
| (i) 色・余白・フォント(CSS 変数) | できた | できた |
| (ii) 行の見た目(偶数行・最後の行) | **条件つき**: `::part(row):nth-child(even)` は無効。部品側が `row-even`・`row-last` という part 名を付けていれば、できた | できた(ふつうの子孫セレクタ + `:nth-child`) |
| (iii) 行の描画の差し替え | 構造の差し替えは、できた(レンダー関数 / 行ごとの名前つきスロット)。**ホストの CSS のクラスは、レンダー関数で中へ描いた要素には当たらない。スロットへ入れた要素には当たる** | レンダー関数で、できた(ホストの CSS も当たる)。スロットは使えない |
| (iv) パンくずを消す / ツールバーへボタンを足す | できた(属性 or `::part(breadcrumb){display:none}` / `slot="toolbar"`) | パンくずは、できた。**ボタンを足すのは、できない**(子要素はツールバーへ入らず、部品の描画の前に残る) |
| (v) 文言の差し替え | できた(`locale` 属性、`labels` プロパティ) | できた |
| (vi) ホストの CSS / Tailwind のクラスを内部へ当てる | **できない**(クラスは付くが、規則が当たらない)。条件つき: 部品が `adoptStyles` を用意し、ホストが自分の CSS を `CSSStyleSheet` にして渡せば、できた | できた(`row-class="bg-red-500 p-4 …"`) |

### (i) CSS 変数 — ホスト側のコード(`www/plain/custom.css`)

```css
filetto-browser.themed {
  --filetto-color-fg: rgb(10, 20, 30);  --filetto-color-bg: rgb(250, 240, 230);  --filetto-color-accent: rgb(200, 0, 100);
  --filetto-row-padding-y: 14px;  --filetto-row-padding-x: 24px;  --filetto-font-family: "Courier New", monospace;
}
```

測定値(4 種とも同じ): ホストの `color` `rgb(31,35,40)` → `rgb(10,20,30)`、`background-color` 白 → `rgb(250,240,230)`、`font-family` → `"Courier New", monospace`、行ボタンの `padding` 6px/12px → 14px/24px、パンくずの色 → `rgb(200,0,100)`。部品が `var()` で受けている箇所だけが変わる。

### (ii) `::part`

```css
filetto-browser.parts-structural::part(row):nth-child(even) { background-color: rgb(1, 1, 1); }   /* 効かない */
filetto-browser.parts-structural::part(row):last-child { background-color: rgb(2, 2, 2); }        /* 効かない */
filetto-browser.parts::part(row) { border-top: 3px solid rgb(0, 0, 255); }                        /* 効く */
filetto-browser.parts::part(row):hover { outline: 2px solid rgb(3, 3, 3); }                       /* 効く */
filetto-browser.parts::part(row-even) { background-color: rgb(240, 240, 255); }                   /* 効く(部品が付けた名前) */
filetto-browser.parts::part(row-last) { background-color: rgb(255, 240, 240); }                   /* 効く */
filetto-browser.parts::part(row-button) { padding-left: 40px; }                                   /* 効く */
```

- `CSS.supports('selector(x::part(row):nth-child(even))')` と `…:last-child` は **3 ブラウザとも `false`**(セレクタとして無効)。`x::part(row)` と `x::part(row):hover` は `true`。
- 構造の擬似クラスだけを書いたとき、2 行目・最後の行の背景は変わらなかった(`rgba(0,0,0,0)` のまま)。
- 偶数行・最後の行を変えられたのは、部品側が行ごとに `part="row row-even row-last …"` と**複数の part 名を出している**から(`shared/core.js` の `partsOf`)。部品が用意していない条件(例: 3 行ごと、特定の拡張子)は `::part` では選べない。
- ライト DOM 版は `filetto-browser.lightparts .row:nth-child(even) { … }` でそのまま変えられた(部品の内部のクラス名 `.row` `.row-btn` に依る)。

### (iii) 行の描画の差し替え

**レンダー関数 + 素の DOM**(ホスト側):

```js
el.renderRow = (entry, container) => { container.innerHTML = `<b class="host-util">${entry.name}</b>`; };
```

- 42 行すべてが差し替わり、既定の描画は 0 行。行のクリックで `filetto-select` は引き続き出る(ボタンは部品が持ち、中身だけを差し替える作りにしたため)。
- ホストのクラス `.host-util { background: red; padding: 16px }`: **Shadow DOM 版では当たらない**(背景 `rgba(0,0,0,0)`、padding 0)。ライト DOM 版では当たる。

**レンダー関数 + React のコンポーネント**(`createPortal`。`react-host/src/App.tsx` の `Render`、ホスト側 14 行):

```tsx
const [targets, setTargets] = useState<Map<HTMLElement, FilettoEntry>>(new Map());
const renderRow = useCallback((entry: FilettoEntry, el: HTMLElement) => {
  setTargets((m) => new Map(m).set(el, entry));
  return () => setTargets((m) => { const n = new Map(m); n.delete(el); return n; });
}, []);
<filetto-browser base-url={API} path="docs" renderRow={renderRow} />
{[...targets].map(([el, entry]) => createPortal(<MyRow entry={entry} onStar={…} />, el, entry.path))}
```

| | Shadow DOM 版 | ライト DOM 版 |
| --- | --- | --- |
| React の要素が行の中へ描かれる | 42 行 | 42 行 |
| ポータルの中の React の `onClick` | **動く**(カウンタが 1 になる) | 動く |
| ディレクトリへ移動した後の後始末 | 行 1・ポータル 1(残骸なし) | 同じ |
| ポータルの中の Tailwind のクラス(`flex bg-amber-200 p-4`、`text-red-600`) | **当たらない**(`display: block`、背景なし、padding 0) | 当たる |
| コンソールのエラー・警告 | なし | なし |

**行ごとの名前つきスロット + React の子要素**(Shadow DOM 版だけ。`Slots`、ホスト側 8 行):

```tsx
<filetto-browser base-url={API} path="docs" row-slots onfiletto-load={(e) => setEntries(e.detail.entries)}>
  <button slot="toolbar" id="host-btn" className="bg-blue-600 text-white px-3" onClick={…}>Upload</button>
  {entries.map((e) => (
    <span key={e.path} slot={`row:${e.path}`} style={{ display: 'contents' }}><MyRow entry={e} onStar={…} /></span>
  ))}
</filetto-browser>
```

- Shadow DOM 版: 42 個の子要素がそれぞれの行のスロットへ割り当てられ(`assignedSlot.name === 'row:docs/file-1.txt'`)、行の中に表示された。**Tailwind のクラスが当たる**(`display: flex`、`bg-amber-200`、`padding: 16px`)。React の `onClick` も動く。ホスト側は一覧(`filetto-load` の detail)を自分の state に持つ必要がある。
- ライト DOM 版: スロットが無いので、子要素は行の中へ入らない。React が描いた 43 個の子と部品が描いた `div.root` が同じ親の下に並ぶ(子の数 44)。この検査の範囲ではエラーは出なかったが、行の差し替えにはならない。
- 部品の作り: Svelte は `<slot name={式}>` を書けないので `<svelte:element this={'slot'} name={'row:' + e.path}>` で動的な名前のスロットを出した(ビルド・動作とも通った)。Lit は `<slot name=${…}>` で書ける。
- Svelte 版はレンダー関数の受け口に action(`use:`)を使った。svelte 5.63.0 はビルド時に `Actions (use:) are deprecated. Use attachments ({@attach ...}) instead` の警告を出す(動作はする)。`{@attach}` への書き換えは試していない。

### (iv) パンくず・ツールバー

```html
<filetto-browser hide-breadcrumb …></filetto-browser>                      <!-- 属性: nav 自体が描かれない -->
<style>filetto-browser.nocrumb::part(breadcrumb) { display: none; }</style>  <!-- CSS: Shadow DOM 版 -->
<style>filetto-browser.nocrumb-light .breadcrumb { display: none; }</style>  <!-- CSS: ライト DOM 版 -->
<filetto-browser …><button slot="toolbar" class="host-util">Upload</button></filetto-browser>
```

- Shadow DOM 版: ボタンは `toolbar` スロットへ割り当てられ、ツールバーの矩形の内側に表示される。ホストのクラス(`.host-util`、Tailwind の `bg-blue-600`)が当たり、React の `onClick` も動く。
- ライト DOM 版(Svelte・Lit とも): 子要素は消えずに残るが、**ツールバーの中へは入らない**。子の並びは `SPAN#hs, BUTTON#hb, DIV.root`(部品の描画が子の後ろへ足される)。Svelte の `shadow: "none"` では `<slot name="toolbar">` を書いたままビルドは通ったが、割り当ては起きない。ライト DOM 版でツールバーへ足す手段(レンダー関数など)は作っていない。

### (v) 文言

```html
<filetto-browser locale="en" …>   <!-- 再読み込み/ルート/名前で絞り込み → Reload/Root/Filter by name -->
<script>el.labels = { reload: '更新する', root: 'HOME' };</script>   <!-- 個別の上書き。指定しない文言は locale のまま -->
```

実行中に属性・プロパティを変えても表示が追随した(4 種とも)。

### (vi) ホストの CSS / Tailwind のクラスを内部へ

`<filetto-browser row-class="bg-red-500 p-4 shadow-lg translate-x-2" className="block border-4 border-green-500">`(React + Tailwind v4)

| | 行の `background` | `padding-left` | `box-shadow` | `translate` | ホスト要素自身の `border`(`className`) |
| --- | --- | --- | --- | --- | --- |
| Shadow DOM 版 | `rgba(0,0,0,0)`(当たらない) | 0px | none | none | 4px(当たる) |
| Shadow DOM 版 + `adoptStyles` | 赤(当たる) | 16px | 当たる | 8px | 4px |
| ライト DOM 版 | 赤(当たる) | 16px | 当たる | 8px | 4px |

`adoptStyles` のホスト側のコード:

```tsx
import twText from './index.css?inline';   // Vite + @tailwindcss/vite がコンパイル済みの CSS を文字列で返した
const sheets = useMemo(() => { const s = new CSSStyleSheet(); s.replaceSync(twText); return [s]; }, []);
<filetto-browser … adoptStyles={sheets} />
```

- `shadow-lg` の computed 値は、Shadow DOM 版 + `adoptStyles` とライト DOM 版で**完全に同じ文字列**(`… rgba(0,0,0,0.1) 0px 10px 15px -3px, rgba(0,0,0,0.1) 0px 4px 6px -4px`。3 ブラウザ)。この見本では**ホストのページ自身も同じ Tailwind の CSS を読んでいる**。ホストのページに Tailwind が無い状態で、シートだけをシャドウルートへ入れたときの `@property` の欠落(机上調査 6.3)は測っていない。
- `adoptStyles` を入れた後も部品自身のスタイルは保たれた(行ボタン `display: flex`)。
- 素の HTML でも同じ(`fetch('/plain/custom.css')` の文字列を `replaceSync` して渡すと `.host-util` が当たった)。
- ライト DOM 版では、ホストのクラスと部品の規則が同じ要素で競合する(下の結果 4)。この検査では `bg-red-500`・`p-4` が部品の `.row` の規則(背景・padding を指定していない)と衝突しなかった。

## 結果 4. 様式の隔離

測り方: 部品の内部の 11 個の要素について computed style 約 40 項目と大きさを、CSS なしのページ(基準)と比べた(`test.mjs` の `METRICS`)。

ホストの敵対的な CSS(`www/plain/hostile.css`):
```css
* { box-sizing: content-box; }  button { all: unset; }  a { color: red; }
ul { padding: 40px; list-style: square; }  li { margin: 20px; }  p { margin: 30px; font-size: 30px; }
input { border: 5px dashed red; width: 300px; }  span { letter-spacing: 3px; }
body { font-family: "Times New Roman", serif; font-size: 20px; color: rgb(128, 0, 128); line-height: 3; }
.row { margin-left: 50px; }  .list { border: 9px solid red; }  .name { text-transform: uppercase; }
```

| | 敵対的な CSS で変わった項目 | Tailwind v4 の preflight(React のホスト)で変わった項目 | 部品の CSS がホストへ漏れた項目 |
| --- | --- | --- | --- |
| Svelte Shadow DOM | **0** | **0** | 0 |
| Lit Shadow DOM | **0** | **0** | 0 |
| Svelte ライト DOM | **3**: `.list` の `border-top-width` 0 → 9px / `.name` の `letter-spacing` normal → 3px / `.name` の `text-transform` none → uppercase | **1**: `.root` の `box-sizing` content-box → border-box | 0 |
| Lit ライト DOM | 同じ 3 項目 | 同じ 1 項目 | 0 |

- ライト DOM 版で `button { all: unset }`・`* { box-sizing }`・`ul { padding }`・`li { margin }`・`input { border }` が**測った項目を**変えなかったのは、部品の規則(`.row-btn.svelte-<hash>` / `filetto-browser .row-btn`)の詳細度がホストの要素セレクタより高く、かつ部品がその項目を明示していたため。部品が明示していない項目(上の 3+1 項目)と、同じクラス名(`.list` `.name`)を使ったホストの規則は通った。測っていない項目(`all: unset` が消す他のプロパティ)への影響は見ていない。
- 漏れの検査: ホスト側に部品の内部と同じクラス名・タグの要素(`ul.list > li.row.selected > button.row-btn.reload.crumb > span.name.size.icon`、`p.status.error`、`input.filter`)を置き、部品を読み込む前後で 11 項目を比べた → 4 種とも変化なし。ライト DOM 版で漏れなかった理由は、Svelte はスコープ用クラス(`.row.svelte-471nnb`)、Lit 版は自分でタグ名を前置したセレクタにしたため(Lit 自体はライト DOM の CSS を隔離しない)。
- **継承するプロパティは Shadow DOM も越える**(`www/plain/inherit.css`: `body { letter-spacing; text-transform; word-spacing; font-style: italic; font-weight: 700; text-align }`): 4 種とも、行の名前とパンくずの `font-style` normal → italic、`font-weight` 400 → 700 が変わった。部品は `:host` で `font-family`・`font-size`・`line-height`・`color` だけを指定している。`letter-spacing`・`text-transform`・`word-spacing`・`text-align` が変わらなかったのは、測った要素が `<button>` の中にあり UA のスタイルが打ち消すため(部品が隔離したのではない)。

スタイルの置き場所(1 ページに 3 個置いたとき):

| | 置き場所 | 3 個置いたとき |
| --- | --- | --- |
| Svelte Shadow DOM | シャドウルートの中の **`<style>` 要素 2 個**(本体 + 入れ子の `RowDefault`)。`adoptedStyleSheets` は 0 | インスタンスごとに 2 個・計 2,045 文字ずつ**複製**(3 個で 6 要素) |
| Lit Shadow DOM | シャドウルートの `adoptedStyleSheets` 1 枚。`<style>` は 0 | 1 枚の `CSSStyleSheet` を共有 |
| Svelte ライト DOM | `document.head` の `<style>` 2 個(`:host, filetto-browser {…}`、`.icon.svelte-1ll37cn {…}`) | 増えない(2 個のまま) |
| Lit ライト DOM | `document.adoptedStyleSheets` 1 枚(この見本の実装) | 増えない |

## 結果 5. CSP(`style-src 'self'`・`script-src 'self'`、`'unsafe-inline'` なし)

素の HTML(5183)と React(5184)で同じ結果。スクリプトは外部ファイルだけなので `script-src 'self'` の違反は 4 種とも 0 件。一覧の取得・表示・移動は 4 種とも動いた(`connect-src` に API のオリジンを書いた場合)。

| | スタイル | 測定値(CSP なしの基準: ホスト `display: block`、枠 1px、行ボタン `flex` / 12px、`ul` padding 0 / `list-style: none`) | 違反の報告 |
| --- | --- | --- | --- |
| **Svelte Shadow DOM** | **当たらない** | ホスト `inline`、枠 0px、行ボタン `inline-block` / 6px(Firefox 4px)、`ul` padding 40px / `disc`、入れ子の `.name` の `flex-grow` 0 | `style-src-elem` 2 件(`<style>` 2 個が遮断) |
| **Svelte ライト DOM** | **当たらない** | 同上 | `style-src-elem` 2 件(`document.head` への `<style>`) |
| **Lit Shadow DOM** | 当たる | 基準と同じ | `style-src-elem` 0 件 |
| **Lit ライト DOM**(`document.adoptedStyleSheets`) | 当たる | 基準と同じ | `style-src-elem` 0 件 |

- Chromium のコンソール(Svelte): `Applying inline style violates the following Content Security Policy directive 'style-src 'self''. Either the 'unsafe-inline' keyword, a hash ('sha256-…'), or a nonce ('nonce-...') is required…`
- **条件つきで Svelte 版を通す方法を 1 つ確かめた**: ホストが CSP へ `<style>` の中身のハッシュを足す(5185: `style-src 'self' 'sha256-t7SsPelx/AyI8nYLBHPZw4mIvXOfYCHWOzPIBZfjUKw=' 'sha256-qUKWOt193YJyiSDJOhw/CZK6FKH9j2SWFmdoANl54I8='`)。3 ブラウザとも Svelte Shadow DOM 版のスタイルが当たった(行ボタン `flex` / 12px、`.name` の `flex-grow` 1)。ハッシュは `<style>` の中身(コンポーネントの CSS)ごとに 1 つで、CSS が変わると値も変わる(`csp-hash.mjs` で算出)。Svelte の `customElement` のオプションに nonce を渡す口があるかは、この実測では試していない(机上調査では「一覧に無い」)。
- **テンプレートの中の静的な `style="…"` 属性**(両方の版に 1 か所だけ入れた: `<span class="icon" style="opacity:0.8">`)は、Svelte・Lit どちらでも `style-src-attr` の違反になった。Chromium・WebKit: 違反の報告は 1 件(テンプレートの解析時)だが、**複製された 42 行の要素には `opacity: 0.8` が当たっていた**。Firefox: 42〜43 件の違反で、**当たらない**(`opacity: 1`)。ブラウザで結果が分かれる。CSSOM 経由(`el.style.setProperty`、Lit の `styleMap`、Svelte の `style:` ディレクティブ)への置き換えは試していない。
- `script-src` に関して: Svelte・Lit とも `eval` / `new Function` を要する違反は出なかった。Trusted Types(`require-trusted-types-for 'script'`)は測っていない(Svelte はテンプレートを `innerHTML` で作る)。

## 結果 6. アクセシビリティとフォーカス

検査のページ: `<h2 id="ttl">書類の一覧</h2><label for="fb">ファイル</label><filetto-browser id="fb" role="region" aria-labelledby="ttl" list-labelledby="ttl">`

| 確かめたこと | Shadow DOM 版 | ライト DOM 版 |
| --- | --- | --- |
| ホスト要素自身の `aria-labelledby="ttl"`(`role="region"`)の名前 | 「書類の一覧」が付く | 付く |
| 内部の `<ul aria-labelledby="ttl">`(ホストの見出しの ID を中から参照) | **届かない**(名前は空。シャドウルートの中に `ttl` が無い) | 届く(名前「書類の一覧」) |
| 部品が文字列で受けて中の `aria-label` へ写す(`list-label="…"`) | 名前が付く | 付く |
| 中の要素へ `ul.ariaLabelledByElements = [ホストの h2]`(要素の参照) | 名前「書類の一覧」が付く(**Chromium だけで確認**) | 付く(同) |
| `<label for="fb">` のクリック | **フォーカスは移らない**(`document.activeElement` は `body` のまま) | 同じ(カスタム要素はラベルの対象にならない) |

- 名前の確認方法: Chromium は CDP の `Accessibility.getFullAXTree`(ブラウザ自身の計算)。Firefox・WebKit は Playwright の `getByRole(…, { name })`(**Playwright 側の計算で、ブラウザのアクセシビリティツリーではない**)。3 ブラウザで Playwright の結果は同じで、Chromium では CDP の結果と一致した。スクリーンリーダー(NVDA・VoiceOver)での読み上げは**確かめていない**。
- 機能の有無: `'referenceTarget' in ShadowRoot.prototype` は **Chromium 161 だけ `true`**(Firefox 162・WebKit 27.2 は `false`)。`ariaLabelledByElements`・`delegatesFocus` は 3 つとも有る。Reference Target を使った参照、`delegatesFocus: true`、`ElementInternals` によるフォーム連携(ラベルの対象にする)は**試していない**。

キーボード(4 種・3 ブラウザで同じ):

- Tab の順: ホストの前のボタン → パンくず「ルート」→「docs」→ 絞り込みの入力欄 → 再読み込み → 1 行目 → 2 行目 …(**行ごとに Tab が 1 回要る**。42 行なら 42 回。矢印キーの移動は実装していない)。Shift+Tab は逆順。
- Shadow DOM 版では `document.activeElement` は常にホスト要素(`FILETTO-BROWSER`)で、実際の要素は `el.shadowRoot.activeElement` で取れる。ライト DOM 版では `document.activeElement` が中の `BUTTON` / `INPUT` そのもの。
- ディレクトリの行で Enter: 移動する(パンくずが `ルート / docs / sub`)。**移動の後、フォーカスは `body` へ落ちる**(フォーカスしていたボタンが DOM から消えるため。部品側でフォーカスを戻す処理は書いていない)。次の Tab は新しい一覧の 1 行目へ入った。
- ファイルの行で Space: `filetto-select` が出て、フォーカスはその行に残る。
- WebKit の Tab の結果は Playwright の Windows ビルドのもの。macOS の Safari の「Tab でボタンへ移動しない」既定の設定の下では確かめていない。

## 結果 7. 同じ部品を 1 ページで 2 回定義

`<script src=A>` の後に `<script src=B>`(どちらも `filetto-browser` を定義。v2 のバンドルは `filetto-preview` も定義)。

| 読む順 | 2 つ目のスクリプト | その後の状態 |
| --- | --- | --- |
| Svelte v1 → Svelte v2 | **例外で中断**(`NotSupportedError`) | `filetto-browser` は v1 のまま動く(`el.version === '1.0.0'`)。**v2 にだけ入っている `filetto-preview` は定義されない** |
| Svelte v2 → Svelte v1 | 例外で中断 | v2 が動く。`filetto-preview` は定義済み |
| Lit v1 → Lit v2 | 例外で中断 | v1 のまま。`filetto-preview` は定義されない |
| Svelte v1 → Lit v2 / Lit v1 → Svelte v2 | 例外で中断 | 先に読んだ方のまま。後の `filetto-preview` は定義されない |

- 例外の文言: Chromium `Failed to execute 'define' on 'CustomElementRegistry': the name "filetto-browser" has already been used with this registry` / Firefox `CustomElementRegistry.define: 'filetto-browser' has already been defined as a custom element` / WebKit `Cannot define multiple custom elements with the same tag name`。
- 先勝ち。バンドルの中の最初の `define` で例外になるので、**同じバンドルの後続の要素の定義も実行されない**(この見本は `customElements.get()` の確認を入れていない)。Lit の「複数の版が読まれた」警告は production ビルドでは出なかった。

共存の手段を 2 つ確かめた(3 ブラウザで同じ):

- **ホストがタグ名を決める**(Svelte の `.element`): タグなしでビルドした ES モジュールを `import` し、`customElements.define('my-files', FilettoBrowser.element)` → 42 行を表示。グローバルの `filetto-browser`(v1)と同じページで共存した。
- **Scoped Custom Element Registry**: `new CustomElementRegistry()` が 3 ブラウザとも使えた。`reg.define('filetto-browser', class extends FilettoBrowser.element {})` → `div.attachShadow({ mode: 'open', customElementRegistry: reg })` の中の `<filetto-browser>` は別のクラスとして動き(1 行を表示)、外のグローバルの `filetto-browser` とは別物。Svelte 製の要素がスコープつきレジストリの中で動くことを確認。Lit 製の要素では試していない。Safari の実機・Chrome の安定版では確かめていない。

## 結果 8. 3 ブラウザでの自動確認

- スクリプト: `test.mjs`(67 項目。項目 1・3・4・5 に加え 6・7・9 も)。結果: `results/chromium.json`・`firefox.json`・`webkit.json`。差の一覧: `node compare.mjs`(出力の控えは `logs/compare.txt`)。
- 3 ブラウザで結果が**違った**のは次だけ:
  1. CSP の下の静的な `style` 属性(結果 5): Firefox だけ適用されない。違反の件数も違う。
  2. CSP で UA の既定に落ちたときの `<button>` の padding(Chromium・WebKit 6px、Firefox 4px)。
  3. `referenceTarget` の有無(Chromium だけ)。
  4. 例外・コンソールの文言、色の値の桁(`lab()` の小数)、既定のフォント。
- WebKit は Safari と同一ではない(0 節)。

## 結果 9. Svelte 5 固有

### 9-a. 入れ子の通常コンポーネントの CSS(`<nest-test>`、`svelte/NestTest.svelte`)

| 子コンポーネント | CSS がシャドウルートの中で当たるか |
| --- | --- |
| 同じビルドの子(`customElement: true` でコンパイル、タグなし) | **当たる**(シャドウルートへ `<style>` が足される) |
| 別パッケージを想定した事前コンパイルの子(`customElement: false`、`css: 'injected'`) | **当たる** |
| 同じビルドの子を `customElement: false`・`css: 'external'` でコンパイル(`dynamicCompileOptions`) | **当たらない**(CSS は別ファイル `svelte-misc.css` へ出る) |
| 事前コンパイルの子(`css: 'external'`、CSS ファイルを import) | **当たらない** |

- 当たらない 2 つは、出力された CSS ファイルを `document` へ `<link>` で読ませても当たらなかった(Shadow DOM の外の規則なので)。
- `<nest-test>` のシャドウルートの `<style>` は 3 個(本体 + 当たる子 2 つ)。`document.head` には何も足されない。

### 9-b. マウントが 1 tick 遅れること

`document.createElement('filetto-browser')` → 属性・プロパティを設定 → `append` の前後で測った。

| 時点 | Svelte 版 | Lit 版 |
| --- | --- | --- |
| `append` の前 | 描画なし。`typeof el.refresh` は **`undefined`**、`el.version`(export した定数)も `undefined`。設定した `el.path` は読める。Shadow DOM 版はこの時点で `shadowRoot` が有る | 描画なし。`el.refresh` は関数、`el.version` も読める。`shadowRoot` はまだ無い |
| `append` の直後(同期) | 描画なし。**`el.refresh()` は `TypeError: el.refresh is not a function`** | 描画なし。`el.refresh()` は Promise を返す |
| マイクロタスク 1 回の後 | 描画あり(`読み込み中…`)。`el.refresh` が関数になる | 描画あり(`読み込み中…`) |
| 600 ms 後 | 一覧あり。`filetto-load` 1 回 | 同じ |

- 初回の描画までの遅れはどちらもマイクロタスク 1 回で、空の状態が画面に出る長さの差は測っていない(FOUC・`:not(:defined)` は未測定)。差が出たのは、**Svelte 版では export した関数・定数がマウント前に存在しない**点。
- DOM の中で同期的に移動(`box.append(el)`): どちらも行の DOM は同じノードのまま、再取得なし。
- **外して 50 ms 後に付け直す**: Svelte 版は外している間に中身が破棄され、付け直すと**作り直し**(行のノードは別物、`filetto-load` が 2 回目、**移動していた先 `docs/sub` が属性の `path="docs"` へ戻る**)。Lit 版は状態を保つ(同じノード、再取得なし、`docs/sub` のまま)。

### 9-c. `on` で始まるプロパティ(`<on-prop-test>`。props: `online`(Boolean)、`onpick`(関数)、`picker`(関数))

| ホスト | `online={true}` | `onpick={fn}` | `picker={fn}` |
| --- | --- | --- | --- |
| 素の JS(`el.onpick = fn`、属性 `online=""`) | 中で `true` | **関数として届く**(中から呼べる) | 届く |
| Svelte 5 のアプリ(`<on-prop-test online={true} onpick={fn} picker={fn}>`) | **中で `false`**(属性も付かない。`line` イベントのリスナ扱い) | **届かない**(`typeof` は `undefined`。`pick` イベントのリスナとして登録され、イベント経由では呼ばれる) | 届く |
| React 19(同じ書き方) | 中で `true`(プロパティへ代入) | **届かない**(`pick` イベントのリスナとして登録される) | 届く |

- 部品の作者が `on` で始まる prop を宣言すること自体はコンパイルも実行もできるが、Svelte と React 19 のホストからはテンプレートの書き方では値を渡せなかった。`on` で始まらない名前の関数 prop(`picker`、`renderRow`)は 3 種のホストすべてで渡せた。

### 9-d. そのほか作っていて分かったこと

- `shadow: "none"` でも `$host()` は使えた(イベントの送出に使用)。`<slot>` を書いたままでもビルドは通るが、割り当ては起きない(結果 3-iv)。
- `<svelte:options customElement={{ tag, shadow, props }}>` の値は静的でなければならないので、Shadow DOM 版とライト DOM 版を同じソースから作るのに、ビルド時の文字列置換(vite-plugin-svelte の `preprocess`)を使った。
- `labels: { type: 'Object' }` と宣言した prop は、属性に JSON でない文字列が入ると要素全体が描かれなくなる(結果 1-b の「定義が後」の場合)。

---

## 測れなかったこと・試していないこと

- **Safari(macOS / iOS)・Chrome の安定版・Edge** の実機。WebKit と Chromium は Playwright 同梱のビルドだけ。
- **スクリーンリーダー**(NVDA・VoiceOver)の読み上げ。Firefox・WebKit のアクセシビリティツリーそのもの(Playwright 側の計算で代用)。
- Reference Target を使った ID 参照、`delegatesFocus`、`ElementInternals`(フォーム連携・`<label for>` の対象化)、Shadow DOM の中のダイアログのフォーカストラップ。
- **SSR / ハイドレーション**(Next.js App Router、Declarative Shadow DOM)。React のホストはクライアント描画だけ。
- React のホストが npm パッケージとして部品を `import` する形(この見本は、ホストのオリジンに置いたバンドルを `<script>` で読む形だけ)。ホスト自身が Svelte のときのランタイムの重複。
- Vue・Angular・Solid・Preact のホスト。Svelte のホストは `on` の検査だけ。
- 型の自動生成(Custom Elements Manifest、`@wc-toolkit/jsx-types` など)。型は手書きだけ。Vue の `GlobalComponents`、Svelte の `SvelteHTMLElements` 向けの宣言は書いていない。
- Tailwind: ホストのページに Tailwind が無い状態でシャドウルートへ Tailwind のシートを入れた場合の `@property` の欠落、部品の内部で Tailwind を使う構成、Tailwind v3 のホスト。
- CSP: nonce を使う構成、Trusted Types、`style` 属性を CSSOM へ置き換えた場合、Svelte のトランジション・`style:` ディレクティブを使った場合。
- Svelte のバンドルの大きさの内訳、Svelte の action を `{@attach}` へ置き換えた版、圧縮の設定(terser など)を変えた場合。
- 描画の性能(行数を増やしたときの時間、`renderRow` + ポータル 1,000 行など)、FOUC の長さ。
- HTTPS のページから `http://localhost:8791` への接続(混在コンテンツ・ローカルネットワークへのアクセスの許可)。ホストはすべて `http://localhost`。
- 資格情報つきの fetch、API のエラーのうち 403 forbidden-origin の表示(400・404 だけ確認)。

## 試して失敗し、直したこと(記録)

- 最初の検査で、React の `#sel` を待たずに読んで空文字になった(React の state 反映前)。待ちを入れて解消。イベント自体は届いていた。
- 最初のキーボードの検査は、一覧の先頭がファイル(`file-1.txt`)であることを見落とし、Enter でディレクトリへ移動する確認になっていなかった。ディレクトリの行(`sub`)へフォーカスしてから Enter を押す形へ直した。
- 最初の `::part` の検査は、構造の擬似クラスの規則と名前つき part の規則を同じクラスへ書き、どちらが効いたか区別できなかった。クラスを分けて測り直した。
