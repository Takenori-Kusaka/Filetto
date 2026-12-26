# S0-025 実測: ヘッドレス方式(コア + アダプタ)とその周辺

実測日: 2026-12-26。置き場所: `s0025/headless/`(以下のパスはすべてここからの相対)。
この文書は動かして確かめた事実だけを書く。確かめていないことは「未確認」と明記し、末尾にまとめた。

## 0. 環境

| 項目 | 版 |
| --- | --- |
| OS / Node / npm | Windows 11 / Node v26.13.0 / npm 11.20.0 |
| Filetto のサーバー | `s0025/harness/serve.mjs`(Filetto-work の dist。hono 5.0.5)をポート 8792 で起動 |
| TypeScript / Vite / esbuild | 7.1.2 / 8.4.6 / 0.28.2 |
| React / Vue / Svelte | react・react-dom 19.3.1 / vue 3.5.48 / svelte 5.63.0 |
| Vite のプラグイン | @vitejs/plugin-react 6.4.0 / @vitejs/plugin-vue 6.1.2 / @sveltejs/vite-plugin-svelte 7.4.0 |
| Tailwind | tailwindcss 4.3.5 + @tailwindcss/vite 4.3.5 |
| Playwright | 1.66.1(chromium 161.0.8219.4 / firefox 162.0.1 / webkit 27.2) |
| 型つきクライアント | hono 5.0.5 / @hono/zod-openapi 1.7.0 / zod 4.6.7 / openapi-typescript 7.13.0 / openapi-fetch 0.17.0 |
| レジストリの CLI | shadcn 4.24.1 / shadcn-vue 2.9.0 / shadcn-svelte 1.8.2 |

Playwright について: 指示にあった chromium-1259・firefox-1497・webkit-2336 の 3 つがそろう版は npm に無かった(1.66.0 は 1259/1586/2405、1.66.1 は 1260/1589/2413)。作業中に端末の `ms-playwright` に 1260/1589/2413 がそろっていたので 1.66.1 を使った。途中で 1.66.0 用の firefox-1586・webkit-2405 を 1 回ダウンロードしている(未使用のまま残っている)。

## 1. 構成

```
packages/core/src/index.ts          コア。依存 0。DOM に触れない(217 行。並べ替えを足す前は 193 行)
packages/react/src/index.ts         React 19 のアダプタ useFileBrowser(useSyncExternalStore)
packages/react/src/generic.ts       同、コアのメソッド名を書かない変種(4 節)
packages/vue/src/index.ts           Vue 3 のアダプタ(shallowRef)
packages/svelte/src/index.svelte.ts Svelte 5 のアダプタ($state.raw)
packages/vanilla/src/index.ts       素の JS のアダプタ(spread と mountFileBrowser)
packages/react-ui/src/index.tsx     既定の見た目 <FileBrowser>(+ filetto.css)
hosts/react/        React 19 + Vite + Tailwind のホスト(ポート 5191。?view= で見本を切り替える)
hosts/html/         ビルドなしの HTML(5192。import map で dist/*.js を読む)
hosts/vue/ hosts/svelte/   動く最小の見本(5193 / 5194)
hosts/react-shadcn/ hosts/vue-shadcn/ hosts/svelte-shadcn/   7 節の取り込み先
registry/           shadcn のレジストリ(5195 で配る)
typed-client/       5 節(server / consumer-hc / consumer-types-only / consumer-openapi)
tests/run.mjs       Playwright の確認(結果は tests/results.json、画面は tests/shots/)
tools/              build.mjs(配布物と大きさ) / static.mjs / make-registry.mjs / kill-port.ps1
snapshots/before-sortby/   並べ替えを足す前の packages(4 節の差分の基準)
```

コアの形(要点):

```ts
createFileBrowser({ baseUrl, fetch?, initialPath?, id?, onOpen? }) => {
  getState(): { path, entries, crumbs, loading, error, selected, active, sortKey, sortDescending }
  subscribe(listener): () => void
  navigate(path) / up() / reload() / select(path) / setActive(path) / open(entry) / sortBy(key)
  getListProps() / getRowProps(entry) / getBreadcrumbProps(i) / getSortProps(key)   // prop getter
}
```

- prop getter は DOM の小文字の名前で返す(`role` `aria-*` `tabindex` `onclick` `ondblclick` `onkeydown`)。フレームワークごとの名前の違いはアダプタが直す。
- キーボードは「一覧の要素が 1 つのタブ位置で、`aria-activedescendant` が行を指す」型にした。コアは `element.focus()` を呼ばないので、DOM に触れずに済んだ。
- コアが DOM に触れないので、**キーボードで動かした行を画面内へスクロールする処理はホスト側に要った**(各ホストで 3〜4 行。`document.getElementById(id)?.scrollIntoView({ block: 'nearest' })`)。既定コンポーネントはこれを内側に持つ。

## 2. 再現の手順

```sh
cd s0025/headless && npm install
node tools/build.mjs                                   # dist/*.js と大きさの表
PORT=8792 ALLOWED_ORIGINS=http://localhost:5191,http://localhost:5192,http://localhost:5193,http://localhost:5194 node ../harness/serve.mjs &
(cd hosts/react && npx vite &) ; (cd hosts/vue && npx vite &) ; (cd hosts/svelte && npx vite &)
node tools/static.mjs 5192 hosts/html lib=dist &
node tests/run.mjs                                     # 3 ブラウザ。絞るときは node tests/run.mjs firefox html
powershell -NoProfile -File tools/kill-port.ps1 -Ports 8792,5191,5192,5193,5194,5195   # 止める
```

はまった点(事実):
- 3 つの Vite が同じ `node_modules/.vite` を共有して「504 Outdated Optimize Dep」になった。各ホストの `vite.config.ts` に `cacheDir: '.vite-cache'` を足して解消した。
- Git Bash が引数 `/lib/=dist` を Windows のパスへ書き換えた。`static.mjs` の引数を `lib=dist` の形にした。

## 3. 結果

### 3.1 ホスト側が書く量(測ること 1)

一覧・移動(ダブルクリックと Enter)・パンくず・エラー表示・選択・キーボード操作・スクロール追従まで動く見本の行数(`wc -l`。空行を含む)。

| ホスト | ファイル | 行数 | 内訳 |
| --- | --- | --- | --- |
| (a) React 19(コア+アダプタ) | `hosts/react/src/HeadlessList.tsx` + `headless-list.css` | 30 + 4 = **34** | tsx 30(うちスクロール追従 4)、CSS 4 |
| (a) 素の HTML(ビルドなし) | `hosts/html/index.html` | **38** | import map・CSS・描画を 1 ファイルに含む(うち要素を使い回す `sync` 関数 5) |
| (a) Vue 3 | `hosts/vue/src/App.vue` | **33** | script・template・style を含む |
| (a) Svelte 5 | `hosts/svelte/src/App.svelte` | **31** | script・マークアップ・style を含む |
| (b) React 19(既定コンポーネント) | `hosts/react/src/DefaultMin.tsx` | **6** | import 2 行 + `<FileBrowser {...props} />` 1 行(残りは関数の枠) |

- 4 つのホストとも、同じ Playwright の確認(23 項目)が 3 ブラウザで通った(3.8)。
- 素の HTML で最初に書いた「状態が変わるたびに全部の要素を作り直す」版(`hosts/html/naive-rerender.html`、34 行)は、**Firefox でだけダブルクリックが効かなかった**(1 回目のクリックで行の要素が入れ替わり、`dblclick` が届かない)。Chromium と WebKit では動いた。要素を使い回す 5 行を足した版(`index.html`)は 3 ブラウザで通った。
- 素の HTML は `<script type="importmap">` で `@filetto-spike/core` と `@filetto-spike/vanilla` を `dist/*.js` へ向けた。3 ブラウザとも読めた。

### 3.2 配布物の大きさ(測ること 2)

`node tools/build.mjs`(esbuild で bundle + minify、ESM、他パッケージとフレームワークは external。gzip は level 9)。単位はバイト。

| 配布物 | 並べ替えを足す前 raw / gzip | 並べ替えを足した後 raw / gzip |
| --- | --- | --- |
| コア | 2,293 / 1,135 | 2,843 / 1,334 |
| React のアダプタ | 703 / 415 | 756 / 430 |
| Vue のアダプタ | 673 / 400 | 720 / 414 |
| Svelte のアダプタ(runes をコンパイルした後) | 583 / 333 | 630 / 349 |
| 素の JS のアダプタ | 363 / 265 | 363 / 265 |
| 既定コンポーネント `<FileBrowser>`(JS) | 2,051 / 976 | 2,348 / 1,099 |
| 既定コンポーネントの CSS | 1,261 / 538 | 1,451 / 581 |
| 参考: 既定コンポーネント + React アダプタ + コアを 1 つに束ねたもの(react は外) | 4,876 / 2,140 | 5,776 / 2,480 |
| 参考: 素の JS のアダプタ + コア | 2,568 / 1,268 | 3,118 / 1,466 |

ソースの行数(並べ替えを足した後): コア 217、React 34、Vue 38、Svelte 33、素の JS 26、既定コンポーネント 86 + CSS 28。

### 3.3 カスタマイズの範囲(測ること 3)

2 つの見本で同じ 6 要求を満たし、Playwright で計算後のスタイルと DOM を 3 ブラウザで確かめた。
- A = コア+アダプタだけ: `hosts/react/src/HeadlessCustom.tsx`(35 行)
- B = 既定コンポーネント: `hosts/react/src/DefaultCustom.tsx`(30 行)+ `default-custom.css`(2 行)+ `filetto-layered.css`(1 行)

| 要求 | A コア+アダプタ | B 既定コンポーネント |
| --- | --- | --- |
| (i) 色・余白・フォント | できた。ホストのマークアップに Tailwind のクラスを書くだけ | できた。CSS 変数 4 つを上書き |
| (ii) 偶数行・最後の行 | できた。`even:bg-amber-100 last:font-bold` を `<li>` に書く | できた。`classNames.row` に同じクラスを渡す |
| (iii) 行の描画の差し替え | できた。`<li {...fb.getRowProps(entry)}>` の中身がホストのもの | できた。`renderRow`。role・aria は外側の `<li>` に残る(42 行すべてで確認) |
| (iv) パンくずを消す・ボタンを足す | できた。書かなければ出ない。ボタンは `fb.reload()` を呼ぶ | できた。ただし**既定コンポーネント側に `breadcrumbs` と `toolbar` というプロップを用意してあったから**。用意していない場所(例: 行と行の間、状態表示の位置)は変えられない |
| (v) 文言の差し替え | できた。文言はすべてホストのもの(コアは文言を持たない) | できた。`labels` プロップ(10 個の文言)。**サーバーが返すエラーの文言は日本語のまま**(`error.code` で出し分けるのはホスト側) |
| (vi) Tailwind / グローバル CSS のクラス | できた | **条件つき**(下記) |

B の (vi) の条件(実測): 既定の CSS を普通に import すると、Tailwind 4 のユーティリティが既定の CSS に負ける場合があった。`:where()` で詳細度を 0 にしてあっても、Tailwind 4 のユーティリティはカスケードレイヤー(`@layer utilities`)の中にあり、レイヤーに入っていない CSS が常に勝つため。

- 観測: `classNames.row = 'px-6'` を渡しても、行の `padding-left` は既定の 20px のまま(3 ブラウザ。`?view=default-custom-unlayered`)。
- 既定の CSS がその性質を指定していない場合は効いた(`text-lg` → 18px、`even:bg-amber-100`、`last:font-bold`)。
- ホスト側で既定の CSS をレイヤーへ入れると `px-6` が効いた(24px。3 ブラウザ)。ホストが書いたのは次の 1 行:

```css
/* hosts/react/src/filetto-layered.css */
@import "@filetto-spike/react-ui/filetto.css" layer(components);
```

ホスト側で書いたコード(B の全体):

```tsx
<FileBrowser
  {...props}
  labels={lang === 'en' ? en : undefined}                                  // (v)
  breadcrumbs={crumbs}                                                      // (iv)
  toolbar={(fb) => <button onClick={() => void fb.reload()}>host: reload</button>}  // (iv)
  renderRow={(entry) => <HostRow name={entry.name} kind={entry.kind} />}    // (iii)
  classNames={{ root: 'host-card themed', row: 'px-6 even:bg-amber-100 last:font-bold', list: 'text-lg' }} // (ii)(vi)
/>
```
```css
.themed { --filetto-fg: rgb(0, 51, 102); --filetto-bg: rgb(250, 250, 240); --filetto-row-pad: 10px 20px; --filetto-font: 'Courier New', monospace; } /* (i) */
```

A の一覧の部分:

```tsx
<ul {...fb.getListProps()} aria-label={t.files} className="text-lg max-h-80 overflow-auto">
  {fb.entries.map((entry) => (
    <li key={entry.path} {...fb.getRowProps(entry)} className="px-6 py-[10px] even:bg-amber-100 last:font-bold aria-selected:bg-sky-200 data-active:outline">
      <HostRow name={entry.name} kind={entry.kind} />
    </li>
  ))}
</ul>
```

### 3.4 コアの API を 1 つ増やしたときの変更量(測ること 4)

コアへ並べ替え(状態 `sortKey` `sortDescending`、操作 `sortBy(key)`、prop getter `getSortProps(key)`)を足した。`diff -r snapshots/before-sortby/<pkg>/src packages/<pkg>/src` の数。

| 対象 | 足した行 | 消した行(=書き換え) | 変更箇所 | 中身 |
| --- | --- | --- | --- | --- |
| コア | 32 | 8 | 10 | 型、並べ替えの関数、`sortBy`、`getSortProps` |
| React のアダプタ | 5 | 3 | 5 | 型の import、`Pick` の列挙、型の 1 行、操作の受け渡し、getter の受け渡し |
| Vue のアダプタ | 5 | 3 | 5 | 同上 |
| Svelte のアダプタ | 5 | 3 | 5 | 同上 |
| 素の JS のアダプタ | 0 | 0 | 0 | コアをそのまま返しているため |
| 既定コンポーネント(tsx) | 10 | 1 | 4 | 文言 3 つ、スロット名、ボタン 5 行 |
| 既定コンポーネント(CSS) | 3 | 0 | 1 | 並べ替えのボタンの見た目 |
| ホスト(`DefaultCustom.tsx` の英語の文言) | 1 行を書き換え | | 1 | 文言の型に 3 つ増えたので、英語の一式を渡していたホストが型エラーになった |

- アダプタの変更は 3 つとも同じ形で、**コアのメソッドを 1 つずつ名前で受け渡す書き方にしていたこと**から来ている。
- メソッド名を書かない変種(`packages/react/src/generic.ts`、27 行。コアの全関数をそのまま通し、`get〜Props` という名前のものだけ `normalize` で包む)を作り、`HeadlessCustom` をこれに差し替えて 3 ブラウザで同じ確認が通ることを確かめた。この形では、API を増やしてもアダプタの変更は 0 行になる(型は `FileBrowserState & Omit<FileBrowser, 'getState' | 'subscribe'>`)。Vue・Svelte で同じ変種は作っていない(未確認)。
- 状態が増えただけでは、どのアダプタも変更が要らなかった(状態はオブジェクトごと渡しているため)。
- アダプタがフレームワークごとに持つ固有の処理は、(1) 購読を反応性へつなぐ 3〜4 行 (2) プロップ名の変換表 (3) getter を反応性に追跡させる 1 行、の 3 つだった。変換表は React が 4 項目(`tabindex→tabIndex` `onclick→onClick` `ondblclick→onDoubleClick` `onkeydown→onKeyDown`)、Vue が 3 項目(`onClick` `onDblclick` `onKeydown`)、Svelte 5 は 0(小文字のまま受け取る)。

### 3.5 型つきクライアントの配り方(測ること 5)

注意: ここのサーバーは Filetto の `src/api/app.ts` と同じ 2 経路を持つ**写し**(`typed-client/server/src/`)。Filetto 本体は変更していない。クライアントの実行は 8792 の実サーバーに対して行った。

#### (a) Hono の `hc`

| 確かめたこと | 結果 |
| --- | --- |
| 今の `app.ts` と同じ書き方(`const app = new Hono(); app.get(...)`、戻り値の型が `Hono`)の型を `hc` に渡す | **型が付かない**。`hc<AppType>()` の `client.api` は `unknown` になり、`client.api.files` は `TS18046: 'client' is of type 'unknown'` |
| 経路をメソッドチェーンで書き、戻り値の型を推論に任せる(`app-chained.ts`) | 型が付いた。応答の `entries[].kind` が `'file' \| 'directory'`、未知の経路・未知のクエリのキーが型エラー |
| クエリの型 | ハンドラーの中で `c.req.query('path')` を読むだけでは入力の型に出ない。`hono/validator` の `validator('query', ...)` を挟むと `{ query: { path?: string } }` が付いた |
| エラーの型 | ハンドラー自身が `c.json(..., 400)` で返すものだけが型に入る。`notFound`・`onError`・ミドルウェアが返す 404・403 は型に入らない(実行時は 404 の本文を受け取れた) |
| 型だけを配れるか | `tsc --declaration` の `.d.ts` は 1,457 バイト(2 経路)。中に `import("hono/hono-base")` `import("hono/types")` `import("hono/utils/http-status")` が残る |
| 利用者側に hono が要るか | **要る**。(1) 型: hono を入れていない利用者(`consumer-types-only`)では、`skipLibCheck: true` だと**エラーにならずに `AppType` が `any` になった**。`skipLibCheck: false` だと `TS2307: Cannot find module 'hono/hono-base'`。(2) 実行時: `hc` 自体が `hono/client` にある |
| 大きさ | `hono/client` の `hc` だけを束ねて minify: 4,947 バイト / gzip 2,164。利用者の `node_modules/hono` は 1.4 MB |
| 生成の手順 | 無い(サーバーの型を import するだけ)。サーバーの型が変わると、`.d.ts` を配り直す |

#### (b) OpenAPI 文書からの生成

| 確かめたこと | 結果 |
| --- | --- |
| `@hono/zod-openapi` 1.7.0 が hono 5.0.5 で動くか | 動いた(peerDependencies は `hono >=4.13.18`、`zod ^4.0.0`)。`app.doc31('/openapi.json', ...)` が OpenAPI 3.1 の文書を返し、経路も応答した。不正な列挙値(`sort=zzz`)は 400 と ZodError の本文になった(**Filetto のエラーの形 `{error:{code,message}}` とは別の形**。そろえるには `defaultHook` などが要ると思われるが未確認) |
| サーバー側の書き換え量 | 経路ごとに `createRoute({...})` と Zod のスキーマを書く。2 経路で `app-openapi.ts` は 29 行(同じ 2 経路の `app-chained.ts` は 18 行) |
| OpenAPI 文書の大きさ | `openapi.json` 3,987 バイト(整形つき) |
| 型の生成 | `npx openapi-typescript ../server/openapi.json -o src/schema.d.ts` → 132 行・3,686 バイト、34.6 ms |
| クライアント | `openapi-fetch` の `createClient<paths>()`。応答・クエリの列挙・未知のパスが型で検査された。**エラーの本文も型が付いた**(文書の 400・404 から。`error.error.code` が 5 つの列挙)。実サーバーで 200(42 件)と 404 を確認 |
| 利用者側の依存 | 実行時は `openapi-fetch`(依存は型だけの `openapi-typescript-helpers`)。hono も zod も要らない。生成済みの `schema.d.ts` を配れば、利用者は `openapi-typescript` も要らない |
| 大きさ | `openapi-fetch` を束ねて minify: 6,566 バイト / gzip 2,606 |
| 追随の手順 | サーバーを変える → 文書を出し直す → `openapi-typescript` を再実行 → `schema.d.ts` を配り直す |
| その他 | `openapi-typescript` 7.13.0 の peerDependencies は `typescript ^5.x`。利用者側に入れると TypeScript 5.9.3 が入った(Filetto 本体は 7.1.2) |

#### (a) と (b) の併用

- `@hono/zod-openapi` で作った app の型を `hc` に渡すこともできた。列挙のクエリ(`sort`)は `'name' | 'size'` のままで、`string | string[]` へは広がらなかった(机上調査の Issue #831 の件。この版・この書き方では再現しなかった)。
- その `.d.ts` は `import { OpenAPIHono } from '@hono/zod-openapi'` を含む。利用者側に `@hono/zod-openapi` と `zod` が無いと、`.d.ts` ではなく**使う側の行で**型エラーになった(`Property 'files' does not exist on type 'ClientRequest<string, string, ...>'`)。入れると `node_modules` は 46 MB になった。
- 型検査の時間: 2 経路では 0.06〜0.21 秒で、差は測れなかった(経路が多いときの時間は未確認)。

### 3.6 アクセシビリティ(測ること 6)

prop getter が返すもの:

| getter | 返す属性・ハンドラー |
| --- | --- |
| `getListProps()` | `role="listbox"` `tabindex="0"` `aria-busy` `aria-activedescendant` `onkeydown` |
| `getRowProps(entry)` | `id` `role="option"` `aria-selected` `data-kind` `data-active` `onclick` `ondblclick` |
| `getBreadcrumbProps(i)` | `type="button"` `aria-current="location"`(最後だけ) `data-crumb` `onclick` |
| `getSortProps(key)` | `type="button"` `aria-pressed` `data-sort` `onclick` |

`aria-label` は getter が返さない(文言を持たないため)。ホストが書く。

Playwright で確かめた操作(React・素の HTML・Vue・Svelte・既定コンポーネントの 5 ホスト × 3 ブラウザですべて通過):

| 操作 | 結果 |
| --- | --- |
| Tab で一覧へ届く | 届いた(ヘッドレスの 4 ホストは 3 回、既定コンポーネントは 7 回。パンくずとボタンの数の差) |
| ↓ を 3 回 / ↑ | `aria-activedescendant` が 3 行目 → 2 行目へ動いた |
| Space | その行が `aria-selected="true"` になった |
| End / Home | 最後の行(42 行目)/ 最初の行。End の後、その行は一覧の表示範囲内にあった(ホスト側のスクロール追従による) |
| ↓ で `sub` まで動かして Enter | ディレクトリへ移動した。移動の後もフォーカスは一覧に残った |
| Backspace | 上の階層へ戻った |
| Shift+Tab でパンくずへ戻り Enter | ルートへ移動した |
| アクセシビリティツリー(`ariaSnapshot`) | `listbox "ファイル"` の下に `option "DIR docs"` … と出た |

ホストが prop getter を使わなかったとき(`hosts/react/src/NoGetters.tsx`。状態と `fb.navigate` `fb.open` だけを使い、`<a onClick>` と `<li onClick>` で描く)に欠けたもの(3 ブラウザ):

- Tab を 6 回押しても、パンくずにも一覧にも届かない(フォーカスは `BODY` のまま)。
- `role="listbox"` `role="option"` が無い。アクセシビリティツリーは `list` / `listitem` になる。
- `aria-selected` `aria-activedescendant` `aria-current` が無い。矢印・Enter・Space・Backspace・Home・End は何も起きない。
- マウスのクリックによる移動は動いた。

### 3.7 コードをコピーさせる型(測ること 7)

用意したもの: `registry/registry.json`(item は `file-browser` の 1 つ。ファイルは既定コンポーネント・React のアダプタ・コア・CSS の 4 つ)。`npx shadcn@latest build` で `registry/public/r/file-browser.json`(14,427 バイト)ができ、`tools/static.mjs` で 5195 から配った。

| 確かめたこと | 結果 |
| --- | --- |
| `npx shadcn@latest add http://localhost:5195/r/file-browser.json --yes`(取り込み先に `components.json` を手で置いた) | 入った。`src/components/file-browser.tsx` `src/hooks/use-file-browser.ts` `src/lib/core.ts` `src/components/filetto.css` の 4 ファイル。import は `@/hooks/use-file-browser` `@/lib/core` へ書き換わり、`tsc` が通り、ブラウザで一覧が出た |
| npm のパッケージのソースをそのまま載せられるか | 載せられなかった。パッケージ名での import(`@filetto-spike/core`)を `@/registry/filetto/core` の形へ書き換えた写しを作る必要があり、`tools/make-registry.mjs`(15 行)を書いた |
| 取り込み時にソースが変わるか | 変わった。`core.ts` の**先頭のコメント 2 行が消えた**(レジストリの JSON には入っている。shadcn-vue では残った)。ほかの行は同じだった |
| 配布側を更新(並べ替えを足した版へ)し、利用者が 1 行を手で編集した状態で `add … --dry-run` | 「4 files will be overwritten」と一覧が出た。ファイルは変わらない |
| `add … --diff` | 4 ファイルの差分が出た(216 行)。**配布側の変更(並べ替えの追加)と、利用者の編集(1 行)が同じ差分の中に区別なく並んだ**。利用者の編集は「消える行」として出た。ファイルは変わらない |
| `--diff` の表示 | 利用者側の 1 行が、実ファイル(単一引用符・セミコロンあり)と違う形(二重引用符・セミコロンなし)で表示された |
| `add … --overwrite --yes` | 4 ファイルが配布側の版に置き換わり、**利用者の編集は消えた**。配布側の変更だけを取り込む手段(3 方向のマージ、`update` コマンド)は `add --help` に無かった |
| `npx shadcn-vue@latest add <同じ URL> --yes` | 読めて 4 ファイルを書いた(`src/components/filetto/file-browser.tsx` `src/composables/filetto/use-file-browser.ts` `src/lib/filetto/core.ts`)。中身は React の `.tsx` のまま。**import の書き換え先が実際の置き場所と合わなかった**(`@/components/use-file-browser` `@/components/core`) |
| `npx shadcn-svelte@latest add <同じ URL> --yes` | **読めなかった**。`ZodError: files[n].target … expected string`(shadcn-svelte のスキーマは各ファイルに `target` を要求する) |

### 3.8 Playwright での自動確認(測ること 8)

`node tests/run.mjs` の結果(`tests/results.json`): 3 ブラウザ × 10 ホストで **545 項目、失敗 1**。

| ホスト(view) | 項目数 | chromium | firefox | webkit |
| --- | --- | --- | --- | --- |
| react-headless | 23 | 全通過 | 全通過 | 全通過 |
| react-default(並べ替えの 2 項目を含む) | 25 | 全通過 | 全通過 | 全通過 |
| html | 23 | 全通過 | 全通過 | 全通過 |
| html-naive-rerender(作り直し版) | 23 | 全通過 | **4 項目目で停止**(ダブルクリックが効かない。3.1) | 全通過 |
| vue | 23 | 全通過 | 全通過 | 全通過 |
| svelte | 23 | 全通過 | 全通過 | 全通過 |
| react-default-custom(6 要求) | 14 | 全通過 | 全通過 | 全通過 |
| react-default-custom-unlayered | 14 | 全通過(`px-6` が効かないことを観測として確認) | 同左 | 同左 |
| react-headless-custom(6 要求。`generic.ts` を使用) | 14 | 全通過 | 全通過 | 全通過 |
| react-no-getters(欠けるものの確認) | 6 | 全通過 | 全通過 | 全通過 |

- 23 項目の中身: 一覧 42 件、日本語名、パンくずの数、ダブルクリックでの移動、パンくずでの移動、3.6 のキーボード操作、404・400(outside-root)・サーバー停止時のエラー表示、コンソールのエラーと警告が無いこと。
- サーバーが止まっているときのエラーの文言はブラウザごとに違った(`Failed to fetch` / `NetworkError when attempting to fetch resource.` / `Load failed`)。コアは `code: 'network'` にまとめている。

## 4. 測れなかったこと・確かめていないこと

- **スクリーンリーダーでの実際の読み上げ**(NVDA・VoiceOver など)。確かめたのは属性・フォーカス・アクセシビリティツリーまで。`listbox` という role がファイル一覧に合うか(`grid` や `tree` との比較)も確かめていない。
- **実機の Safari**。Playwright の WebKit(Windows)での確認だけ。macOS の Safari はボタンへの Tab 移動の既定が違うが、確かめていない。
- **Angular・Solid・Preact のアダプタ**、**SSR**(React のアダプタは `getServerSnapshot` を渡しているが、サーバー側の描画は試していない)。
- **Vue・Svelte のアダプタの「メソッド名を書かない変種」**。React でだけ作った。
- **Vue・Svelte 向けの既定コンポーネント**。作っていない(既定の見た目を 3 フレームワークぶん持つときの量は測れていない)。
- **複合 UI での薄さ**。測ったのは一覧・パンくず・並べ替えまで。ゴミ箱・履歴・検索・アップロード・右クリックメニュー・仮想スクロールでアダプタと prop getter がどう増えるかは測っていない。
- **`hc` の型検査の時間**(経路が多いとき)、**`.d.ts` から hono への参照を取り除けるか**(型を展開して束ねる道具は試していない)。
- **Hey API・orval・Kiota**。`openapi-typescript` + `openapi-fetch` だけを試した。
- **`@hono/zod-openapi` の検証エラーを Filetto のエラーの形へそろえる方法**、**Filetto 本体の `app.ts`(Host・Origin の検査のミドルウェア、`onError`)を `OpenAPIHono` へ移したときの動作**。写しの 2 経路でだけ確かめた。
- **shadcn の名前空間つきレジストリ**(`@filetto/file-browser` の形)、**GitHub のリポジトリをレジストリにする形**、**Vue 版・Svelte 版のスキーマに合わせたレジストリを別に作った場合**。Vue 版・Svelte 版は「React 用の item を読めるか」だけを見た。
- **取り込み時に先頭のコメントが消える条件**(ライセンスの表示を先頭に置いた場合に残るか)。`core.ts` の 1 例だけ。
- **タッチ操作・右から左の言語・ハイコントラスト**。
- `logs/` の下のログ(Vite と shadcn の出力)には端末の絶対パスが含まれている。結果として引用するときは注意が要る。

## 5. 後始末

起動したプロセス(8792、5191〜5196)は `tools/kill-port.ps1` で止め、各ポートが応答しないことを確かめた。`E:/Github/` の下は読んだだけで変更していない。git の操作はしていない。外部へ送ったのは npm のインストールと、unpkg からの `playwright-core` の `browsers.json` の取得(版の照合)だけ。
