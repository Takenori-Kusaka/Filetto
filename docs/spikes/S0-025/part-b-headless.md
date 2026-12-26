# Part B: ヘッドレス UI / コア + アダプタ / コードをコピーさせる型 / API だけ配る型 / 少人数保守の実例

- 確認日: **2026-12-26**(この文書の URL はすべて同日に取得または検索結果の抜粋で確認した。個別に日付を書いていない行も同じ)
- 出所の種類の印:
  - `[npm]` = npm レジストリ(`https://registry.npmjs.org/<パッケージ名>`)の `dist-tags.latest`・公開日・`deprecated` を 2026-12-26 に直接取得した値。人が見るページは `https://www.npmjs.com/package/<パッケージ名>`
  - `[GH-API]` = GitHub の REST API(`repos/<owner>/<repo>`、`/readme`、`/contributors`)を 2026-12-26 に取得した値
  - `[抜粋]` = ページ全文は取得しておらず、検索エンジン(tavily)が返したそのページの本文抜粋で確認したもの。文言は原文どおりだが、前後の文脈は読んでいない
  - `[二次]` = 当事者以外が書いた二次情報
- 採否の推奨は書いていない。事実・得失だけを並べる。

---

## 1. 「ヘッドレス」という語の使われ方

### 1.1 4 つの用法と「頭(head)」が指すもの

| 用法 | 「頭」が指すもの | 残るもの(body) | 一次的な定義の出所 |
| --- | --- | --- | --- |
| ヘッドレス UI ライブラリ | マークアップ・スタイル・出来合いの見た目 | ロジック・状態・イベント処理・アクセシビリティ・API | TanStack Table、Martin Fowler サイト |
| ヘッドレス CMS | プレゼンテーション層(サイトやアプリの表示側) | コンテンツの保管と管理画面、API | Contentful |
| ヘッドレスコマース | ストアフロント(購入者に見える画面) | 商品・カート・注文・決済のバックエンドと API | Shopify Hydrogen、Medusa |
| ヘッドレスブラウザ | ブラウザ自身の可視 UI(ウィンドウ、"chrome") | レンダリングエンジンと自動化の API | Chrome for Developers |

### 1.2 定義の原文

- **TanStack Table**「What is "headless" UI?」: "Headless UI is a term for libraries and utilities that provide the logic, state, processing and API for UI elements and interactions, but **do not provide markup, styles, or pre-built implementations**." 続けて、ヘッドレスなテーブルライブラリの利点として "Full control over markup and styles / Supports all styling patterns / Smaller bundle-sizes / Portable" を挙げる。 https://tanstack.com/table/latest/docs/introduction `[抜粋]`
  - v9 の overview では "Headless doesn't just mean 'bring your own styles'. Because you own the markup, the event handlers, and (optionally) the state, TanStack Table composes cleanly with whatever else your table needs" と、状態を外へ持ち出せることまでを含めて説明している。 https://tanstack.com/table/latest/docs/framework/vue/overview `[抜粋]`
- **Martin Fowler サイト**(Juntao Qiu「Headless Component: a pattern for composing React UIs」): "a Headless Component is a function or object that encapsulates logic, but doesn't render anything itself. It leaves the rendering part to the consumer". ロジックの中身は "the open/close state, the selected item, the highlighted element, and the reactions to user inputs"。 https://martinfowler.com/articles/headless-component.html (本文を取得)
- **Contentful**(ヘッドレス CMS): "the presentation layer ... (also known as the 'head'), is not coupled/attached to the CMS. In short, the term 'headless' essentially means that the presentation layer is separated from the body." https://www.contentful.com/resources/choosing-the-best-cms-for-your-business `[抜粋]`
  - 「ヘッドレス」と「デカップルド」を区別している: デカップルドは front end が "Prepackaged and optional"、ヘッドレスは "None: you build it"。 https://www.contentful.com/blog/difference-between-headless-decoupled-contentful `[抜粋]`
  - この区別は本件に直接関わる。「API だけ配り、UI は参照実装として付ける」型は、Contentful の用語では**デカップルド寄り**であり、厳密なヘッドレスではない。
- **Shopify Hydrogen**(ヘッドレスコマース): サイトの見出しは "Headless in half the time / Shopify's headless stack"。 https://hydrogen.shopify.dev `[抜粋]`。Shopify の記事は Hydrogen を "an opinionated, React-based framework for building custom headless storefronts on Shopify's Storefront API" と書く。 https://www.shopify.com/enterprise/blog/headless-commerce-half-helix `[抜粋]`
- **Chrome**(ヘッドレスブラウザ): "you can run the browser in an unattended environment, without any visible UI. Essentially, you can run Chrome without chrome." https://developer.chrome.com/docs/chromium/headless `[抜粋]`
- **Strapi の定義ページ**は本調査では取得していない(「確かめられなかったこと」へ)。

### 1.3 語の揺れ(本件で誤解が起きやすい点)

- 同じ「ヘッドレス」を名乗っていても、**見た目を一切配らない**もの(TanStack Table、Zag.js、Tiptap の本体)と、**既定の見た目つきで配り、data 属性で上書きさせる**もの(Uppy の "headless components" は "They come styled as well but you can override the styles with data attributes" と明記)がある。 https://uppy.io/docs/react `[抜粋]`
- Tiptap は「ヘッドレス」を "it comes without a set user interface" の意味で使い、別に UI テンプレートを配る。 https://github.com/ueberdosis/tiptap(README)`[抜粋]`
- Algolia Autocomplete は `autocomplete-core` を "fully headless: you're in charge of creating your own autocomplete renderer" とし、`autocomplete-js` を "Renderers provide a UI to headless autocomplete experiences built with autocomplete-core" と位置づける(コア=ヘッドレス、上の層=レンダラ)。 https://www.algolia.com/doc/ui-libraries/autocomplete/api-reference/autocomplete-core/createAutocomplete `[抜粋]`

---

## 2. ヘッドレス UI ライブラリの方式の分類と現状

### 2.1 方式 A: フレームワーク非依存のコア + フレームワークごとのアダプタ(TanStack)

| ライブラリ | コアのパッケージ `[npm]` | アダプタ(npm で実在を確かめたもの)`[npm]` | 公式ドキュメントの記載 |
| --- | --- | --- | --- |
| TanStack Table | `@tanstack/table-core` 9.3.8(2026-12-25) | react / preact / vue / solid / svelte / angular / lit / alpine / ember の各 `-table` が 9.3.8。`@tanstack/qwik-table` は **8.21.3(2025-04-14)で止まっている** | v9 の告知: "ten dedicated framework adapters, plus the framework-agnostic @tanstack/table-core"。列挙は React・Preact・Octane・Vue・Solid・Svelte・Angular・Ember・Lit・Alpine。 https://tanstack.com/blog/announcing-tanstack-table-v9 `[抜粋]` |
| TanStack Query | `@tanstack/query-core` 5.108.10 | react / preact / vue / solid(5.108.10)、svelte 6.4.13、`@tanstack/angular-query` 5.108.10、`@tanstack/lit-query` 0.3.2 | 対応一覧ページは React・Preact・Vue・Angular・Solid・Svelte・Lit。 https://tanstack.com/query/latest/docs/framework `[抜粋]` |
| TanStack Virtual | `@tanstack/virtual-core` 3.22.2 | react 3.15.4 / vue 3.14.4 / svelte 3.14.4 / solid 3.14.4 / angular 6.2.4 / lit 3.16.4 | 公式の対応一覧ページは未取得 |
| TanStack Form | `@tanstack/form-core` 1.33.6 | react / vue / solid / svelte / angular 1.33.6、lit 1.25.6、preact 1.30.6 | installation: react・vue・angular・solid・lit・svelte。React には `-start` `-nextjs` `-remix` のメタフレームワーク用アダプタが別にある。 https://tanstack.com/form/latest/docs/installation `[抜粋]` |

- 観察(事実): **アダプタごとに版の進み方がそろっていない**。Table の Qwik は v8 のまま、Form の lit と preact はコアより古い版、Query の lit は 0.x。`@tanstack/angular-query-experimental` は `deprecated`("Moved to @tanstack/angular-query")だが、公式の対応一覧ページの抜粋は旧名を表示していた(文書の追随遅れ)。`[npm]`
- Table のドキュメントの導入ページは "for TS/JS, React, Vue, Solid, Qwik, and Svelte" と旧い列挙のまま。 https://tanstack.com/table/latest/docs/introduction `[抜粋]`
- カスタマイズの API の型: **フック(`useTable` など)がインスタンスを返し、利用者がマークアップを全部書く**。コアは vanilla JS からも直接使える("or you can use the core directly in vanilla JavaScript via @tanstack/table-core")。 https://tanstack.com/table/latest/docs/framework/react/overview `[抜粋]`

### 2.2 方式 B: 状態機械(Zag.js)+ その上のコンポーネント(Ark UI)

- **Zag.js**: "a framework agnostic toolkit"、"The component interactions are modelled in a framework agnostic way. We provide adapters for JS frameworks"。 https://zagjs.com/overview/introduction `[抜粋]`
  - npm で実在を確かめたアダプタ: `@zag-js/react` `vue` `solid` `svelte` `preact` `vanilla`、いずれも 1.49.5(2026-12-18)。`@zag-js/lit` は存在しない。`[npm]`
  - 公式サイトの文言は場所により "Works with React, Vue and Solid" と "Vue, React, Svelte and Solid" が混在(文書が古い箇所がある)。
  - API の型: `useMachine(machine, props)` → `connect(service, normalizeProps)` → `api.getRootProps()` などの **prop getter をスプレッド**する。フレームワーク差は `normalizeProps` が吸収する。 https://zagjs.com `[抜粋]`
  - アダプタの書き方の手引きがあり、反応性の型ごとの出発点を示す(フック型 → React/Preact、シグナル → Solid、ref/watch → Vue、コンパイラ管理 → Svelte、"Subscriptions without a component runtime" → Vanilla JavaScript)。 https://zagjs.com/guides/framework-adapters `[抜粋]`
- **Ark UI**: "a headless component library ... for React, Solid, Vue, and Svelte"、"Built on top of Zag.js state machines"。 https://ark-ui.com/docs/components/collapsible.mdx?framework=react `[抜粋]`
  - `@ark-ui/react` `vue` `solid` 5.40.3、`@ark-ui/svelte` **5.25.4**(同日公開だが版番号が別系列)。`[npm]`
  - API の型: 複合コンポーネント + **`asChild`** + `ark` ファクトリ + data 属性。 https://ark-ui.com/docs/guides/composition `[抜粋]`

### 2.3 方式 C: フレームワーク固有

| 製品 | 対象 | 現状(2026-12)`[npm]` | カスタマイズの API の型 | 出所 |
| --- | --- | --- | --- | --- |
| Headless UI | React / Vue | `@headlessui/react` 2.2.10(2026-04-07)、`@headlessui/vue` **1.7.23(2024-09-09)**。Vue は v2 が出ていない | レンダープロップ、data 属性(v2)。本調査で API の型は公式ページで未確認 | 版は `[npm]`。Vue の件は 6 節 |
| Radix Primitives | React | 統合パッケージ `radix-ui` 1.10.0(2026-12-25) | **`asChild`**(`Slot`)、`data-state` などの data 属性 | https://radix-ui.com/primitives/docs/guides/composition 、 https://www.radix-ui.com/primitives/docs/guides/styling `[抜粋]` |
| React Aria | React | `react-aria` 3.54.0、`react-aria-components` 1.23.0(2026-12-02) | **2 層**: フック(`useButton` が DOM props を返す)と Components(`render` プロップ、`className` の関数形=レンダープロップ、`slot`、コンテキスト) | https://react-aria.adobe.com/hooks 、 https://react-aria.adobe.com/customization `[抜粋]` |
| Base UI | React | `@base-ui/react` 1.10.0(2026-12-18)。旧名 `@base-ui-components/react` は deprecated | **`render` プロップ**(要素または関数)、`useRender`、data 属性、CSS 変数。"Radix UI uses an asChild prop, while Base UI uses a render prop" | https://base-ui.com/react/handbook/composition 、 https://base-ui.com/react/utils/use-render `[抜粋]` |
| Melt UI | Svelte | 旧 `@melt-ui/svelte` 0.86.6(2025-03-28)。次世代 `melt` 0.44.0(2026-01-04、Svelte 5 runes) | **ビルダー**(`new Toggle({...})` の `toggle.trigger` をスプレッド)とコンポーネントの 2 通り | https://github.com/melt-ui/next-gen/tree/main/packages/melt `[抜粋]` |
| Bits UI | Svelte 5 | `bits-ui` 2.24.3(2026-12-19) | 複合コンポーネント + **`child` スニペット**(v1 で `asChild` から置換) | https://bits-ui.com/docs/migration-guide 、 https://www.bits-ui.com/docs/child-snippet `[抜粋]` |
| Reka UI | Vue | `reka-ui` 2.13.0(2026-12-25)。旧名とされる `radix-vue` は 1.9.17(2025-02-28)で止まっている | `asChild` と思われるが**公式ページで未確認** | `[npm]` のみ |
| Kobalte | SolidJS(対象は公式ページの文面で未確認) | `@kobalte/core` 2.1.2(2026-12-23) | **`as` プロップ**(要素・コンポーネント・コールバック)による多態 | https://kobalte.dev/docs/core/overview/polymorphism `[抜粋]` |
| Angular CDK | Angular | `@angular/cdk` 22.3.5(2026-12-23) | ディレクティブ(本調査で詳細は未確認) | `[npm]` |
| Angular Aria | Angular | `@angular/aria` 22.3.5。v21 で developer preview、**v22 で stable** | "headless, accessible directives"。"All you have to do is provide the HTML structure, CSS styling, and business logic" | https://angular.dev/guide/aria/overview 、 https://angular.dev/roadmap `[抜粋]` |

### 2.4 カスタマイズの API の型(横断の整理)

| 型 | 仕組み | 代表 | 得失(出所に書かれている範囲) |
| --- | --- | --- | --- |
| フック / prop getter | 状態と `getXxxProps()` を返し、利用者が要素を書いてスプレッド | TanStack、Zag.js、React Aria hooks、Autocomplete の `autocomplete-core`、Uppy の `useDropzone` | DOM を完全に握れる。React Aria: "Hooks return DOM props ... You'll render your own elements and decide the exact structure" |
| レンダープロップ(関数を子や `className` に渡す) | 状態を引数に受けて描く | React Aria Components、Headless UI | 状態に応じた出し分けを宣言的に書ける |
| `asChild`(Slot) | 既定の要素を描かず、子要素へ props と挙動を合成 | Radix、Ark UI、(旧)Bits UI、Clerk Elements | Ark: 単一の子だけ、という制約("ensure you pass only a single child element") |
| `render` プロップ | 差し替える要素または関数を渡す | Base UI、React Aria Components | Vidstack の作者: "render props instead of asChild for cleaner TypeScript"(6 節) |
| data 属性 / CSS 変数 | 状態を `data-state` などで露出し、CSS だけで上書き | Radix、Base UI、Uppy、Ark UI | フレームワークに依らない。DOM 構造は変えられない |
| スロット / スニペット | 名前つきの差し込み口 | Vue InstantSearch のスロット、Bits UI の `child`、FullCalendar の Vue 版 | フレームワーク固有の書き方になる |
| テンプレート(関数や文字列) | 部品単位で HTML を返す | InstantSearch.js の `templates` | 用意された差し込み口しか変えられない |
| コンポーネントの差し替え(`components` / `slots` プロップ) | 部位ごとに自前のコンポーネントを渡す | Vidstack の `slots`(75 か所) | Vidstack の作者自身が限界として挙げた(6 節) |
| テーマのオブジェクト(appearance) | 変数・要素ごとのスタイルを JS で渡す | Stripe Appearance API、Clerk `appearance`、AG Grid Theming API | iframe や Shadow DOM の内側にも届く。構造は変えられない |

---

## 3. コア + ラッパーを配っている実在の組み込み製品

### 3.1 一覧表

版はすべて `[npm]`(2026-12-26)。

| 製品 | 配布の形(パッケージ) | カスタマイズの API | フレームワークの対応 | 出所 |
| --- | --- | --- | --- | --- |
| **Uppy** | コア `@uppy/core` 6.5.0 + プラグイン(`@uppy/dashboard` 6.0.5 など。UI は内部で Preact)+ ラッパー `@uppy/react` 6.2.1 / `@uppy/vue` 4.1.1 / `@uppy/svelte` 6.1.1 / `@uppy/angular` 2.0.3 + 共有 UI `@uppy/components` 2.2.1 | **3 段**: (1) 出来合いの `<Dashboard />`("you can't customize the UI")、(2) ヘッドレスコンポーネント(既定の見た目つき、`data-uppy-element` と `data-state` で上書き)、(3) フック(`useDropzone` が `getRootProps` / `getInputProps` を返す) | React・Vue・Svelte(ヘッドレスとフックは **Svelte 5 のみ**)・Angular。Angular にヘッドレス/フックがあるかは未確認 | https://uppy.io/docs/react 、 https://uppy.io/docs/svelte 、 https://github.com/transloadit/uppy.io/blob/main/docs/framework-integrations/svelte.mdx `[抜粋]` |
| **Tiptap** | コア `@tiptap/core` 3.35.3 + `@tiptap/pm`(ProseMirror)+ 拡張 + ラッパー `@tiptap/react` / `@tiptap/vue-3` / `@tiptap/vue-2`。`@tiptap/svelte` は npm に無い | 本体は UI なし("Tiptap doesn't come with a toolbar or menus, so you build them yourself")。**UI は別に「コードをコピーさせる型」で配る**: "Tiptap UI Components are not published as an npm package. The CLI copies them into your project as source files you own"(`npx @tiptap/cli@latest add <component>`)。UI Components は React だけ | React・Vue 2/3 は公式ラッパー。Svelte・素の JS はコアを直接使う手引き | https://tiptap.dev/docs/getting-started/editor 、 https://tiptap.dev/docs/ui-components/getting-started/overview `[抜粋]` |
| **AG Grid** | コア `ag-grid-community` 37.0.0(素の JS でも使える)+ ラッパー `ag-grid-react` / `ag-grid-angular` / `ag-grid-vue3` + 有償 `ag-grid-enterprise`。旧モジュール式 `@ag-grid-community/core` は 32.3.9(2025-08)で止まっている | **Theming API**(`themeQuartz.withParams({...})`、`withPart(...)`。内部は CSS 変数)+ 各フレームワークのコンポーネントをセルなどへ差し込む | JS・React・Angular・Vue | https://www.ag-grid.com/angular-data-grid/theming-migration 、 https://www.ag-grid.com/vue-data-grid/styling-tutorial `[抜粋]` |
| **FullCalendar** | v7(7.2.0、2026-12-17)。`fullcalendar`(素の JS)、`@fullcalendar/react`、`@fullcalendar/preact`、`@fullcalendar/vue3`、`@fullcalendar/angular`、`@fullcalendar/web-component` | v7 で**テーマシステム**を新設("Huge selection of className and content-injection settings")。`fc-*` クラスは既定の DOM から消えた。shadcn・MUI・Bootstrap 5 用のテーマ。themes サイトのコード生成が "React/Preact components, Vue components with slots, Angular standalone components" を出す | v7 で **React 版は Preact のコネクタをやめ React で実装し直した**("is no longer a connector around internal Preact rendering. It is now implemented in React itself")。素の JS・Angular(素の JS 経由)・Vue 3・Web Component は内部 Preact 11 | https://fullcalendar.io/docs/upgrading-from-v6 、 https://github.com/fullcalendar/fullcalendar/releases `[抜粋]` |
| **Algolia InstantSearch** | 3.2 に詳述 | | | |
| **Algolia Autocomplete** | `@algolia/autocomplete-core` 1.19.15(ヘッドレス)+ `@algolia/autocomplete-js`(レンダラ)+ `autocomplete-theme-classic`(CSS)+ プラグイン群 | `autocomplete-js` は "an agnostic virtual DOM renderer"。既定は Preact で描き、**`renderer` オプションへ `createElement` / `Fragment` / `render` を渡して React などへ差し替える**。さらに自由が要れば `autocomplete-core` の prop getter(`getRootProps()` `getInputProps()` `getItemProps()` …)で自前レンダラを書く | JS・Preact・React・Vue。公式ドキュメントは現在、全ページの冒頭で "Prefer using the Autocomplete widget from InstantSearch instead of the standalone Autocomplete library" と案内している | https://www.algolia.com/doc/ui-libraries/autocomplete/api-reference/autocomplete-js 、 https://www.algolia.com/doc/ui-libraries/autocomplete/integrations/using-react `[抜粋]` |
| **DocSearch** | v5(5.3.0)。`@docsearch/js`(素の JS、CDN の UMD は `window.docsearch`)、`@docsearch/react`、`@docsearch/css`、下位の `@docsearch/core`(状態・キーボード・プロバイダ)、`@docsearch/modal`、`@docsearch/sidepanel`、`@docsearch/sidepanel-js` | `@docsearch/css` のスタイル(分割して読める)。下位パッケージで "Composable API" | 素の JS と React | https://docsearch.algolia.com/docs/packages/overview 、 http://docsearch.algolia.com/docs/migrating-from-v4 `[抜粋]` |
| **Stripe Elements** | `@stripe/stripe-js` 10.5.1 は**ローダ**(`loadStripe` が Stripe.js を読み込む)。本体は必ず `js.stripe.com` から読む: "Don't include the script in a bundle or host a copy of it yourself"(PCI 準拠のため)。`@stripe/react-stripe-js` 8.0.1 が React のラッパー | **Appearance API**: `theme`(`stripe` / `night` / `flat`)→ `variables` → `rules`。rules は "Conditions that target individual DOM elements **within iframe** of the payment form"。Embedded Checkout は "renders inside a Stripe-owned iframe ... CSS from your host page ... doesn't cross the iframe boundary" | 素の JS と React(公式)。他フレームワークの公式ラッパーは未確認 | https://docs.stripe.com/sdks/stripejs-react 、 https://docs.stripe.com/elements/appearance-api 、 https://docs.stripe.com/payments/checkout/customization/appearance `[抜粋]` |
| **Clerk** | コア `@clerk/clerk-js` 6.50.6 + UI `@clerk/ui` 1.48.0 + SDK: `@clerk/react` 6.22.4(旧 `@clerk/clerk-react` は deprecated)、`nextjs`、`vue`、`nuxt`、`astro`、`expo`、`react-router`、`tanstack-react-start`、`chrome-extension` ほか | (1) 出来合いのコンポーネント + **`appearance` プロップ**(`theme` / `variables` / `elements` / `options`)。素の JS では `clerk.mountSignIn(div)`。(2) 自前の UI はフックで作る(Core 3 で作り直し)。(3) **Clerk Elements**(`asChild` を持つ無スタイルの複合コンポーネント)は **Core 3(2026-03-03)で非推奨**: "Deprecated in favor of the redesigned hooks, which cover the same custom UI use cases with less complexity"。Elements は最後まで "currently only works with Next.js App Router" だった | 多数(上記) | https://clerk.com/changelog/2026-03-03-core-3 、 https://clerk.com/docs/guides/customizing-clerk/elements/overview 、 https://clerk.com/docs/js-frontend/guides/customizing-clerk/appearance-prop/overview `[抜粋]`、`[npm]` |
| **Auth0 Lock / Universal Login** | `auth0-lock` 15.0.2(2026-10-13)。README: "We are no longer supporting requests for new features. Only requests for bug fixes or security patches will be considered." | Lock はオプションで設定する埋め込みウィジェット。Auth0 が推すのはホスト側の Universal Login。自由な見た目が要る場合は **ACUL**(Advanced Customizations for Universal Login): 利用者が React・Vue・Svelte・素の JS で画面を書き、Auth0 がホストする(`@auth0/auth0-acul-js`) | Lock は素の JS。ACUL は任意 | `[GH-API]` auth0/lock README、 https://auth0.com/blog/picking-the-right-auth0-customization-for-apps 、 https://auth0.com/docs/ja-jp/customize/login-pages/advanced-customizations `[抜粋]` |
| **Supabase Auth UI** | `@supabase/auth-ui-shared` 0.1.8 + `auth-ui-react` 0.4.7 / `auth-ui-svelte` 0.2.9 / `auth-ui-solid` 0.3.8(いずれも **2024-01 が最後**)。リポジトリは supabase-community へ移り **archived** | テーマ(ThemeSupa)と appearance(本調査で詳細は未確認) | React・Svelte・Solid(Vue は npm に無い) | 6 節 |
| **Mapbox GL JS / MapLibre GL JS** | `mapbox-gl` 3.37.1、`maplibre-gl` 6.23.1。どちらも素の JS のコアだけ。React は別組織(vis.gl)の `react-map-gl` 8.2.0(`@vis.gl/react-maplibre` / `@vis.gl/react-mapbox`)。Angular は `@maplibre/ngx-maplibre-gl` 22.3.4(maplibre の npm スコープ)。Svelte・Vue は第三者(`svelte-maplibre-gl` 2.4.1、`vue-maplibre-gl` 5.6.1) | スタイル仕様(JSON)。コントロールの差し替えは未確認 | コアは非依存。ラッパーは別組織・コミュニティ | `[npm]` のみ |
| **Monaco Editor** | `monaco-editor` 0.58.0。ESM 版。AMD 版は "deprecated and will be removed in future versions"。言語サービスは Web Worker | 公式のフレームワークラッパーは README に無い。React は第三者の `@monaco-editor/react` 4.7.0(npm の最終公開 2025-02-13) | コアだけ | `[GH-API]` microsoft/monaco-editor README、`[npm]` |
| **CodeMirror 6** | `codemirror` 6.0.2(まとめ)+ `@codemirror/state` 6.7.6 / `@codemirror/view` 6.44.5 など。"The packages are distributed as ES6 modules ... not currently practical to run the library without some kind of bundler" | 拡張(extension)の配列。テーマも拡張(`EditorView.theme({...})`) | 公式ラッパーなし。第三者の `@uiw/react-codemirror` 4.25.15、`svelte-codemirror-editor` 2.1.0、`vue-codemirror` 6.1.1(2022-08 が最後) | https://codemirror.net/docs/guide `[抜粋]`、`[npm]` |
| **Swiper** | 1 パッケージ `swiper` 14.5.0 の中に、コア・`swiper/react`・`swiper/vue`・`swiper/element`(Web Components)を同梱 | CSS、モジュール、Swiper Element は Shadow DOM(モジュールの CSS を Shadow DOM へ注入) | React と Vue は公式コンポーネント + フック。**Angular・Svelte・Solid のコンポーネントは v9 で削除**し、Swiper Element(`<swiper-container>` / `<swiper-slide>`)へ寄せた | 6 節 |
| **Shoelace / Web Awesome** | Shoelace `@shoelace-style/shoelace` 2.20.1(2025-03-11 が最後)。リポジトリは **archived**、"Shoelace Is Sunset with no active development"。後継 `@awesome.me/webawesome` 3.16.0(2026-12-09) | Web Components。CSS(parts・カスタムプロパティ)。Shoelace は React 用のラッパーを同梱していた | "Works with all frameworks" | https://github.com/shoelace-style/shoelace 、 https://webawesome.com/docs/resources/migrating-from-shoelace `[抜粋]`、`[GH-API]` |
| **Floating UI** | `@floating-ui/core` 1.8.1 → `@floating-ui/dom` 1.8.1 → `@floating-ui/react-dom` 2.1.10 / `@floating-ui/vue` 2.0.2 / `@floating-ui/react-native` 0.10.10。`@floating-ui/react` 0.27.20(2026-07-11)は**位置決めの上の操作層で React 専用** | ミドルウェアの配列。React はフック | 位置決めは非依存。操作層は React だけ(6 節) | `[npm]`、6 節 |
| **Embla Carousel** | コア `embla-carousel` 8.6.0(2025-04-04)+ `-react` `-vue` `-svelte` `-solid` + プラグイン(autoplay ほか)。v9 は rc04 まで(安定版は未公開)。Angular は README が第三者(donaldxdonald/embla-carousel-angular)へリンク | マークアップは利用者が書く("framework-agnostic")。React は `useEmblaCarousel` フック | React・Vue・Svelte・Solid | `[GH-API]` README、 https://github.com/davidjerleke/embla-carousel/releases `[抜粋]` |
| **Editor.js** | `@editorjs/editorjs` 2.31.7。ブロックごとにプラグイン(`@editorjs/header` など) | プラグイン(Block Tools)。出力は JSON | 公式のフレームワークラッパーは README で確認できず | `[GH-API]` README、`[npm]` |
| **Quill** | `quill` 2.0.3(**2024-11-30 が最後**)。リポジトリの最終 push は 2025-07-25 | テーマ(snow / bubble)とモジュール。詳細は未確認 | 公式ラッパーなし。第三者: `react-quill` 2.0.0(2022-08 が最後)、`ngx-quill` 31.0.1、`@vueup/vue-quill` 1.5.5 | `[npm]`、`[GH-API]` |
| **Milkdown** | `@milkdown/core` / `@milkdown/kit` / `@milkdown/react` / `@milkdown/vue` / `@milkdown/crepe` 7.27.0(2026-12-24)。`@milkdown/svelte` は npm に無い | プラグイン。`crepe` は出来合いのエディタ(詳細は未確認) | React・Vue の公式ラッパー | `[npm]` のみ |
| **BlockNote** | `@blocknote/core` + `@blocknote/react` + UI 別の 3 パッケージ `@blocknote/mantine` / `@blocknote/shadcn` / `@blocknote/ariakit`(0.59.0) | **UI ライブラリごとに見た目のパッケージを分けて配る**型。README は "React rich text editor" と名乗る | React。ライセンスは "The majority of BlockNote is licensed under the MPL-2.0"(一部は別ライセンス。詳細は未確認) | `[GH-API]` README、`[npm]` |
| **Lexical** | `lexical` 0.54.0 + `@lexical/react` + `@lexical/headless` | "Framework Agnostic Core - Works with any UI framework, with official React bindings" | 公式は React だけ。第三者: `lexical-vue` 0.18.0、`svelte-lexical` 0.6.5 | `[GH-API]` README、`[npm]` |

### 3.2 Algolia InstantSearch の詳細

**パッケージの構成(2026-12 時点。v5 系)**

| パッケージ | 版 `[npm]` | 役割 |
| --- | --- | --- |
| `algoliasearch-helper` | 4.0.1 | "Helper for implementing advanced search features with Algolia"(検索の状態と派生の層) |
| `instantsearch-core` | (v5 で新設。版は未取得) | v5 で共有コードをここへ移した: "InstantSearch.js v5 moves shared code into the instantsearch-core package"。`lib/server` `lib/tasks`、`getHighlightedParts` など |
| `instantsearch.js` | 5.0.1(2026-12-22) | 素の JS のライブラリ。ウィジェット・**コネクタ**・テンプレート・ミドルウェア・ルータ。リポジトリの説明では "Core. Vanilla JS library. **All connectors live here** (src/connectors/) and are shared by every flavor" |
| `instantsearch-ui-components` | 1.0.1 | "**Shared UI layer.** Framework-agnostic widget markup + `ais-*` classes via factory components (`createComponent({ createElement, Fragment })`); reused by React directly, Vue via `renderCompat`, JS via the Preact renderer" |
| `react-instantsearch-core` | 8.0.1 | "Headless React: hooks (`useSearchBox`, …) that wrap connectors"。React Native ではこれだけを使う |
| `react-instantsearch` | 8.0.1 | "React DOM widgets = hooks + UI from instantsearch-ui-components"。フックを再輸出 |
| `vue-instantsearch` | 5.0.1 | "Vue 2/3 components wrapping connectors" |
| `instantsearch.css` | 9.0.1 | テーマの CSS |
| `angular-instantsearch` | 4.4.3(2024-09-05)**deprecated** | 下記 |

出所: https://github.com/algolia/instantsearch (README の表)、 https://github.com/algolia/instantsearch/raw/refs/heads/master/CLAUDE.md (リポジトリ内の構成説明)、 https://www.algolia.com/doc/guides/building-search-ui/upgrade-guides/js 、 https://algolia.com/doc/guides/building-search-ui/installation/react `[抜粋]`、版は `[npm]`

**層の重ね方(方式として読むと 4 層)**

1. 検索の状態(`algoliasearch-helper`)
2. **コネクタ**(`connectSearchBox` など。描画を持たないロジック。全フレーバー共通で `instantsearch.js` に置く)
3. フレームワークの束縛(React は `useXxx` フック、Vue はコンポーネントとスロット、素の JS はウィジェット関数)
4. 既定の見た目(`instantsearch-ui-components` の JSX プラグマ非依存のファクトリ → React はそのまま、Vue は `renderCompat`、素の JS は Preact で描く)+ CSS(`instantsearch.css`)

**カスタマイズの API(素の JS 版の公式の説明は 3 段階)**

- **(1) 既定のウィジェット + CSS**: クラス名は `ais-NameOfWidget-element--modifier`(SUIT CSS の命名)。"InstantSearch.js doesn't inject any styles by default"。`cssClasses` オプションで自前のクラスへ置き換えられる。 https://www.algolia.com/doc/guides/building-search-ui/widgets/customize-an-existing-widget/js `[抜粋]`
- **テーマ**: `instantsearch.css@9` は `reset.css` と **Nova / Satellite / Algolia** の 3 テーマ(npm または jsDelivr)。"The InstantSearch.css themes provide CSS variables that you can override"。 https://www.algolia.com/doc/guides/building-search-ui/widgets/customize-an-existing-widget/react `[抜粋]`(Vue のページの抜粋は 8.24.0 で 2 テーマと書いており、ページ間で記載が食い違う)
- **`templates`**: 部品ごとのテンプレート。関数が `html` タグつきテンプレートを返す形が現行("works directly in the browser, no need for a transpiler or a build step")。文字列(Hogan.js)は非推奨。同上 `[抜粋]`
- **(2) コネクタで描画を全部差し替える**: "InstantSearch.js uses connectors to redefine widget behavior and DOM output"。 https://www.algolia.com/doc/guides/building-search-ui/what-is-instantsearch/js `[抜粋]`
- **(3) 独自のコネクタ + 独自のウィジェットを作る**: "a third API layer"。同上。
- React: v7 でコネクタの HOC からフックへ移行(codemod が "Replace connectors with their corresponding Hook")。`useConnector` で任意のコネクタをフック化できる。 https://www.algolia.com/old-docs/guides/building-search-ui/upgrade-guides/react `[抜粋]`

**Angular InstantSearch の非推奨化**

- npm の `deprecated`: "The Angular InstantSearch package is deprecated. For more information and alternative solutions, see Migrating from Angular InstantSearch: https://alg.li/angular-deprecation" `[npm]`
- 公式ブログ(Algolia)の理由: Angular v16 以降の変化について "These challenges significantly impact our ability to maintain and support Angular InstantSearch. **Frequent breaking changes in the evolving framework disrupt our library's functionality** ... leads to lagging in feature parity compared to other libraries." 判断: "This decision will allow us to better allocate our resources towards vanilla JavaScript implementations and other packages"。 https://www.algolia.com/blog/algolia/migrating-from-angular-instantsearch (本文を取得)
- サポート記事: 理由は "the challenges posed by the transition to Angular's Ivy engine, and the elimination of the compatibility compiler"。 https://support.algolia.com/hc/en-us/articles/25691817360529-Angular-InstantSearch-Deprecation `[抜粋]`
- 移行先: **Angular から素の `instantsearch.js` を直接使う**(`InstantSearch` クラスをサービスで包み、ウィジェットの代わりにコネクタを使う)。"InstantSearch.js is agnostic of the Angular version being used"。 https://www.algolia.com/doc/deprecated/instantsearch/angular/v4/guides/upgrade-guides `[抜粋]`
- 読み取れる事実: フレームワーク別ラッパーをやめても、**素の JS のコア + コネクタ**が残っていたので利用者の逃げ道があった。

**v5 / v8 の破壊的変更(2026-12-14 公開)**: `instantsearch.js/es/...` の深い import が解決しなくなった、既定エクスポートの廃止、IE11 と algoliasearch v3 の打ち切り、`searchFunction` の削除など。React 版の移行ガイドは "most utilities aren't public API in v5 ... **Copy the code you need into your project**" と書く。 https://github.com/algolia/instantsearch/releases 、 https://www.algolia.com/doc/guides/building-search-ui/upgrade-guides/react `[抜粋]`

### 3.3 表から読み取れる配布の形の類型(事実の整理)

- **(a) 素の JS のコア + 薄いラッパー**(AG Grid、Embla、Uppy のプラグイン、Tiptap、Lexical、InstantSearch): ラッパーが無いフレームワークでもコアを直接使える。
- **(b) コアの内部に別の描画ライブラリを抱える**(Uppy・FullCalendar・InstantSearch.js・Autocomplete は Preact): 素の JS で動くが、利用者のフレームワークのコンポーネントを差し込むには橋渡しが要る(Autocomplete の `renderer` 差し替え、FullCalendar v7 の React 再実装)。
- **(c) JSX プラグマ非依存の共有 UI**(InstantSearch の `createComponent({ createElement, Fragment })`): 1 つのマークアップ定義を React・Vue・Preact で使い回す。
- **(d) Web Components へ集約**(Swiper Element、Shoelace/Web Awesome、Media Chrome、FullCalendar の `web-component`)。
- **(e) サービス提供者がホストするスクリプト + iframe + テーマのオブジェクト**(Stripe Elements、Clerk の出来合いコンポーネント、Auth0 Universal Login)。
- **(f) UI だけを「コードをコピーさせる型」で別に配る**(Tiptap UI Components、4 節)。
- **(g) UI ライブラリごとに見た目のパッケージを分ける**(BlockNote の mantine / shadcn / ariakit、FullCalendar の shadcn / MUI テーマ)。

---

## 4. コードを利用者のリポジトリへコピーさせる型

### 4.1 shadcn/ui のレジストリ方式

- 位置づけ(公式): "This is not a component library. It is how you build your component library." 従来型との違い: "In a typical library, if you need to change a button's behavior, you have to override styles or wrap the component. With shadcn/ui, you simply edit the button code directly." 自らを "a code distribution platform" と呼ぶ。 https://ui.shadcn.com/docs `[抜粋]`
- **CLI**: npm パッケージ `shadcn` 4.24.1(2026-12-04)。旧名 `shadcn-ui` は deprecated。`[npm]`
  - `add` のオプション: `-o, --overwrite`、`-a, --all`、`-p, --path`、`--dry-run`("preview changes without writing files")、`--diff [path]`、`--view [path]`。 https://ui.shadcn.com/docs/cli `[抜粋]`
  - CLI 3.0(2025-08): namespaced registries、private registries(認証ヘッダ)、検索コマンド、MCP サーバー。 https://ui.shadcn.com/docs/changelog/2025-08-cli-3-mcp `[抜粋]`
  - CLI v4(2026-03): `--dry-run` `--diff` `--view` の追加、shadcn/create の作り直し。 https://ui.shadcn.com/docs/changelog/2026-03-cli-v4 `[抜粋]`
- **`registry.json`**(レジストリの入口): `$schema: https://ui.shadcn.com/schema/registry.json`、`name`、`homepage`、`items[]`。各 item は `name`、`type`(`registry:ui` `registry:block` `registry:component` …)、`title`、`description`、`files[]`(`path` と `type`)、`registryDependencies`。 https://ui.shadcn.com/docs/registry/getting-started `[抜粋]`
- **ホスティングの条件**: "Your registry can be a Next.js, Vite, Vue, Svelte, PHP or any other framework as long as it supports serving JSON over HTTP. It can also be a public GitHub repository with a registry.json file at the root." 同上。
- **Namespaced registries**: 利用者が `components.json` の `registries` に `"@acme": "https://acme.com/r/{name}.json"` を書き、`npx shadcn@latest add @acme/header` で入れる。"It's completely decentralized. There's no central registrar." item は別レジストリの資源へ依存できる(`"@shadcn/card"`, `"@acme/data-table"`)。 https://ui.shadcn.com/docs/changelog/2025-08-cli-3-mcp 、 https://ui.shadcn.com/docs/components-json `[抜粋]`
- **安全の扱い**(公式の記述): "Resources from registries are treated as data, not code"(JSON の解析だけ、スキーマ検証、書き込み先は設定したパスに限る、"The CLI doesn't execute any code from registry resources")。信頼の型は "You trust what you install"。 https://ui.shadcn.com/docs/registry/namespace `[抜粋]`
- **MCP**: "The shadcn MCP server works out of the box with any shadcn-compatible registry." レジストリの根に `registry.json`(索引)があることが前提。 https://ui.shadcn.com/docs/registry/mcp `[抜粋]`
- **公式のレジストリ一覧(Registry Directory)へ載る条件**: オープンソースで公開、スキーマに適合、フラットな構成、`files` に `content` を含めない。 https://ui.shadcn.com/docs/registry/registry-index `[抜粋]`

### 4.2 Vue / Svelte への移植

- **shadcn-vue**: `shadcn-vue` 2.9.0(2026-10-28)。独自のスキーマ `https://shadcn-vue.com/schema/registry.json`。レジストリは "This feature is currently experimental"。レジストリ一覧あり("Community registries are maintained by third-party developers. Always review code on installation")。 https://shadcn-vue.com/docs/registry/getting-started 、 https://www.shadcn-vue.com/docs/registry 、 https://www.shadcn-vue.com/docs/directory `[抜粋]`
- **shadcn-svelte**: `shadcn-svelte` 1.8.2(2026-11-25)。独自のスキーマ `https://shadcn-svelte.com/schema/registry.json`。 https://www.shadcn-svelte.com/docs/registry/registry-json `[抜粋]`
- 事実: **3 つの CLI はスキーマの URL が別々で、レジストリは CLI ごとに用意する**(React 用の item は `.tsx`、Vue 用は `.vue`、Svelte 用は `.svelte`)。1 つのレジストリを 3 つの CLI が相互に読めるかは確かめていない。
- 下回りは別のヘッドレス UI: shadcn-svelte は Bits UI の上に作られている `[二次]`( https://sveltekitui.com/blog/bits-ui-vs-melt-ui )。shadcn-vue と Reka UI の関係は本調査で未確認。

### 4.3 第三者が自前のレジストリで配っている例

- **Tiptap UI Components**: 独自の CLI(`npx @tiptap/cli@latest add <component>`)で "copies the component and the registry files it imports into your project. It also uses your package manager to install npm dependencies"。npm パッケージとしては配らない。React のみ。 https://next.tiptap.dev/docs/ui-components/getting-started/overview `[抜粋]`
- **FullCalendar v7**: shadcn 用のテーマと、themes サイトのコード生成("Code" ボタン)を持つ。 https://github.com/fullcalendar/fullcalendar/issues/7907 `[抜粋]`
- **Video.js v10**: 設計の出自として "We've taken cues from projects like BaseUI, shadcn/ui, and Radix"。スキンを利用者のスタックへ変換する独自コンパイラを持つ(6 節)。 https://www.mux.com/blog/videojs `[抜粋]`
- shadcn 公式ドキュメントの例に `@v0`(v0 のレジストリ)が出る。 https://ui.shadcn.com/docs/components-json `[抜粋]`
- Magic UI・Aceternity など個別の第三者レジストリの現状は本調査で確かめていない。

### 4.4 更新の伝播(利用者がアップデートをどう取り込むか)

- 公式が用意しているのは **`add --dry-run`(書き込まずに一覧)と `add --diff [path]`(1 ファイルの差分)と `add --overwrite`(上書き)**。公式の変更履歴は「Updating primitives」の手順として `shadcn add button --diff` を示す。 https://ui.shadcn.com/docs/changelog/2026-03-cli-v4 `[抜粋]`
- 公式の導入ページに "How do I pull upstream updates in an Open Code approach?" という見出しがあるが、その本文は取得できなかった。 https://ui.shadcn.com/docs `[抜粋]`
- 第三者の検証 `[二次]`: "The shadcn CLI has no merge: `add --diff` lists every difference between your copy and the registry without saying which side made it, and `add --overwrite` replaces the file, edits included." 理由は "a 2-way diff only knows two files ... the component as it was installed, which shadcn does not keep"(導入時点の版を CLI が保存しないので 3 方向マージができない)。`shadcn 4.21.4 has no update command`。 https://wingo-ui.com/blog/update-shadcn-components-without-losing-edits
- Vercel Academy `[二次]`: "This breaks upstream updates, however you can use the shadcn/ui diff command ... Then, you'll need to apply the new updates manually." https://vercel.com/academy/shadcn-ui/updating-and-maintaining-components.md
- 公式の shadcn スキル(エージェント向け)の指示 `[二次]`(引用元は第三者の記事): 更新は `--dry-run` と `--diff` で差分を見て、ローカルの変更があるファイルはエージェントが読み取って統合する。`--overwrite` は明示の承認なしに実行しない。 https://skillselion.hashnode.dev/how-the-shadcn-skill-makes-your-agent-merge-upstream-changes-into-edited-components
- 得失(出所に書かれている範囲): 利用者はコードを自由に変えられる。その代わり、**配布側の修正(不具合・脆弱性の修正を含む)は自動では届かず**、届いたかどうかを配布側は知る手段を持たない。配布側から見ると、semver と npm の依存解決による更新の経路が無い。

---

## 5. API だけを配り、UI は参照実装にする型

### 5.1 ヘッドレス CMS / ヘッドレスコマースが UI をどう配っているか

| 製品 | API / SDK | 参照 UI・スターターの配り方 | 出所 |
| --- | --- | --- | --- |
| **Medusa** | `@medusajs/js-sdk` 2.25.5 + `@medusajs/types`("You can use it in any JavaScript framework, such as Next.js, React, Vue, or Angular")。管理画面用の UI キット `@medusajs/ui` 4.3.12 を別に配る | Next.js Starter Storefront。**単体のスターターリポジトリは非推奨になり**("standalone Next.js Starter Storefront is now deprecated")、Medusa のモノレポの `apps/storefront` として配る形へ移った。"The storefront is hosted separately from the Medusa application. You have the flexibility to choose the frontend tech stack" | https://docs.medusajs.com/starters/nextjs-medusa-starter 、 https://docs.medusajs.com/learn/storefront-development `[抜粋]`、`[npm]` |
| **Shopify Hydrogen** | Storefront API。`@shopify/hydrogen` 2026.10.5、`@shopify/hydrogen-react` 2026.4.6、`@shopify/storefront-api-client` 2.0.1 | CLI のテンプレート(Home・Products・Collections・Cart・Search・Accounts などの経路つき)。`hydrogen-react` は "an underlying package that's framework-agnostic"(React であるがメタフレームワークに依らない、の意)とされていたが、現行ドキュメントは "**It's for legacy Hydrogen, versions 2026-04 and earlier**" と書く | https://hydrogen.shopify.dev 、 https://shopify.dev/docs/api/hydrogen-react/latest.md 、 https://shopify.dev/docs/api/hydrogen/2024-01 `[抜粋]`、`[npm]` |
| **Strapi** | REST / GraphQL。`@strapi/client` 1.6.2(**2026-06-04 が最後**)。管理画面用の `@strapi/design-system` 2.7.0 | **LaunchPad**("the official Strapi demo application")= Strapi のプロジェクト + Next.js のクライアントを 1 リポジトリで配る | https://github.com/strapi/launchpad `[抜粋]`、`[npm]` |
| **Directus** | REST / GraphQL。`@directus/sdk` 28.0.0。拡張用 `@directus/extensions-sdk` 18.1.3 | **directus-labs/starters**: 同じ CMS スターターを **Next.js・Nuxt・Astro・SvelteKit の 4 種**で並べて配る。一部は有償ライセンスキーが前提(`cms-i18n` は "Requires a LICENSE_KEY") | https://github.com/directus-labs/starters 、 https://github.com/directus-labs/starters/tree/main/cms `[抜粋]`、`[npm]` |

- 共通する形: **契約は API(と型つき SDK)**。UI は「動く見本」としてリポジトリごと配り、利用者は fork / clone して自分のものにする。更新の伝播は 4.4 と同じ問題を持つ(スターターを複製した後は自動では届かない)。
- 保守の観察(事実): Medusa はスターターの置き場所を変えた。Shopify は `hydrogen-react` を旧版向けへ下げた。Shopify の管理画面用 UI は `@shopify/polaris` が deprecated("Polaris React is deprecated and no longer maintained ... use Polaris web components")で、**React の部品から Web Components へ寄せた例**でもある。`[npm]`

### 5.2 OpenAPI からのクライアント生成

| ツール | 版 `[npm]` | 生成するもの | 特記 |
| --- | --- | --- | --- |
| `openapi-typescript` + `openapi-fetch` | 7.13.0 / 0.17.0(**どちらも 2026-02-11 が最後**) | 型だけを生成し、実行時は薄い fetch ラッパー(約 6 kb `[二次]`)。React Query 用は別の `openapi-react-query` | 第三者の比較表は `openapi-react-query` を "maintenance mode" と書く `[二次]` |
| Hey API `@hey-api/openapi-ts` | 0.99.0(**2026-06-22 が最後**。1.0 未満) | SDK・型・スキーマ(Zod)・TanStack Query のフックなど。"HTTP clients for Fetch API, Angular, Axios, Next.js, Nuxt, and more"、"20+ plugins"。`@hey-api/client-fetch` は deprecated(0.73.0 から本体に同梱) | https://github.com/hey-api/openapi-typescript `[抜粋]` |
| `orval` | 8.55.0(2026-12-21) | TanStack Query / SWR のフック、クライアント(Axios / Fetch)、MSW のモック。Vue・Svelte・Solid・Angular にも対応 `[二次]` | 公式ドキュメントは未取得 |
| Kiota `@microsoft/kiota` | 1.40.0(2026-12-17) | 多言語のクライアント。TS のバンドルは `@microsoft/kiota-bundle` 1.0.0-preview.117(プレビュー) | 公式ドキュメントは未取得 |
| Hono の RPC `hc` | `hono` 5.0.5(2026-12-22) | **生成なし**。サーバーの `export type AppType = typeof route` をクライアントが `hc<AppType>(url)` で受け、`client.posts.$post({ form: {...} })` の型が付く。旧 `@hono/client` は deprecated(本体の `hono/client` へ統合) | https://hono.dev/docs/guides/rpc `[抜粋]` |
| `@hono/zod-openapi` | 1.7.0(2026-12-24) | Zod のスキーマから OpenAPI 文書を出し、同じ app 型を `hc` に渡せる。注意書き: "A long chain of `.openapi()` calls grows the schema type at each link. Type-checking can slow down when that app type is passed to `hc`"(小さい `OpenAPIHono` に分けて `.route()` で束ねる) | https://github.com/honojs/middleware/tree/main/packages/zod-openapi `[抜粋]` |

- 二次情報の比較表(orval・Hey API・openapi-fetch・Kubb): https://github.com/7nohe/openapi-react-query-codegen 、 https://github.com/codewithagents/openapi-zod-ts (いずれも競合ツールの README で、自分に有利な比較である点に注意)`[二次]`
- 既知の落とし穴(Issue): `@hono/zod-openapi` と `hc` を組み合わせると、列挙型のクエリが `string | string[]` に広がる報告がある。 https://github.com/honojs/middleware/issues/831 `[抜粋]`(現行版で直っているかは未確認)
- `hc` の制約(事実): 型はサーバーの TypeScript の型を import して得るので、**利用者がサーバーと同じリポジトリ(または型を配るパッケージ)を参照できること**が前提。外部の利用者へは OpenAPI 文書 + 生成クライアントのほうが届けやすい。

### 5.3 SDK + 「UI キット」を別に配る型

- Medusa: `@medusajs/js-sdk`(API)と `@medusajs/ui`(React の部品)を別パッケージで配る。`[npm]`
- Clerk: `@clerk/clerk-js`(コア)と `@clerk/ui`(見た目とテーマ)を Core 3 で分けた(`createTheme` は `@clerk/ui/themes/experimental` へ)。 https://clerk.com/docs/guides/development/upgrading/upgrade-guides/core-3 `[抜粋]`
- DocSearch v5: `@docsearch/core`(状態・キーボード)と `@docsearch/modal` / `@docsearch/sidepanel`(見た目)を分けた。 https://docsearch.algolia.com/docs/packages/overview `[抜粋]`
- Algolia: `react-instantsearch-core`(フックだけ)と `react-instantsearch`(見た目つき)。React Native は前者だけを使う。3.2 節。

---

## 6. 少人数で保守する OSS の実例と、当事者の記述

### 6.1 保守者の集中度(コミット数の上位。`[GH-API]` 2026-12-26)

| リポジトリ | 上位のコントリビュータ(コミット数) | 配っているもの |
| --- | --- | --- |
| davidjerleke/embla-carousel | davidjerleke 857、次点は dependabot 48 | コア + React / Vue / Svelte / Solid + プラグイン |
| nolimits4web/swiper | nolimits4web 2960、vltansky 343 | コア + React + Vue + Web Components |
| fullcalendar/fullcalendar | arshaw 6241、次点 77 | 素の JS + React + Preact + Vue 3 + Angular + Web Component + テーマ |
| olifolkerd/tabulator(現 tabulator-tables/tabulator) | olifolkerd 3649、次点 136 | 素の JS のみ(README: "built to work with all the major front end JavaScript frameworks including React, Angular and Vue") |
| Splidejs/splide | NaotoshiFujita 648、次点は dependabot 10 | コア + React / Vue / Svelte のラッパー |
| floating-ui/floating-ui | atomiks 1383、FezVrasta 724 | core / dom / react-dom / react / vue / react-native |
| huntabyte/bits-ui | huntabyte 1040、人では次点 25 | Svelte のみ |
| melt-ui/melt-ui | TGlide 1437、huntabyte 721 | Svelte のみ |
| chakra-ui/zag | segunadebayo 3841、anubra266 414、cschroeter 206 | 状態機械 + 6 アダプタ |
| formkit/auto-animate | justin-schroeder 229、次点 16 | 1 関数 + Vue / React / Solid などの薄い束縛 |
| emilkowalski/sonner | emilkowalski 210、次点 6 | React のみ(Vue・Svelte・Angular への移植は別人の別リポジトリ) |
| transloadit/uppy | arturi 3699、goto-bus-stop 1792、kvz 950 ほか | 会社(Transloadit)が保守 |
| ueberdosis/tiptap | philippkuehn 3157、hanspagel 1462、bdbch 1015 ほか | 会社(Tiptap)が保守 |

### 6.2 「ラッパーをやめた」「Web Components へ寄せた」

**Swiper(Vladimir Kharlampidi / nolimits4web)**

- v9 の移行ガイド: "Swiper Angular components have been removed in v9. Use Swiper Element instead" / "Swiper Solid components have been removed in v9. Use Swiper Element instead" / "Swiper Svelte components have been removed in v9. Use Swiper Element instead"。 https://swiperjs.com/migration-guide-v9 `[抜粋]`
- 作者の Issue での返答(2023-02-01): "New Swiper v9 doesn't have Svelte components anymore, it is recommended to use new Swiper Web Components instead." https://github.com/nolimits4web/swiper/issues/6292 `[抜粋]`
- **その後の揺り戻し**: 当時サイトは React と Vue についても "Swiper Vue components will likely to be removed in future versions. It is recommended to migrate to Swiper Element instead" と告知していたが、**現行サイトからその告知は消えている**(利用者の質問: "The current website however doesn't mention this anymore ... I couldn't find any explanation why the hint has been removed"。回答は付いていない)。 https://github.com/nolimits4web/swiper/discussions/8182 `[抜粋]`
- 現行(v14.5.0)の公式の比較ページ: React と Vue は "Official components + hooks"、Angular・Svelte・Solid は "Yes (via Swiper Element)"。 https://swiperjs.com/compare/swiper-vs-splide `[抜粋]`
- Web Components へ寄せたときに利用者が挙げた問題(Issue #6466): React + TypeScript で `'swiper-container' does not exist on type 'JSX.IntrinsicElements'`、属性が `slidesPerView` ではなく `slides-per-view`、"Pretty bad if there is no SSR compatibility anymore..."、Vue では `isCustomElement` の設定が要る。 https://github.com/nolimits4web/swiper/issues/6466 `[抜粋]`
- 公式ブログ自身が React での不便を書いている: パラメータは props で渡して `init="false"` で手動初期化、イベントは "can not be assigned using React's on[Event] syntax and should be added using .addEventListener"。 https://swiperjs.com/blog/using-swiper-element-in-react `[抜粋]`
- **削除の理由を作者が述べた文章は見つけられなかった**(移行ガイドは事実だけを書く)。

**Algolia(Angular InstantSearch)** — 3.2 節に原文。要点: フレームワーク側の破壊的変更への追随が保てず、素の JS へ資源を寄せた。

**Shopify(Polaris React)** — `deprecated`: "Polaris React is deprecated and no longer maintained. For building Shopify admin experiences, use Polaris web components"。`[npm]`

**Shoelace → Web Awesome** — Web Components のまま後継へ。Shoelace は "has no active development"、リポジトリは archived。 https://github.com/shoelace-style/shoelace `[抜粋]`、`[GH-API]`

### 6.3 逆向き: Web Components からフレームワーク固有の実装へ

**Vidstack(Rahim Alwer)→ Video.js v10**

- Vidstack は deprecated: "Vidstack is deprecated and gets security fixes only until January 2028. Use Video.js 10" `[npm]`。README: "Vidstack is in security-only maintenance." `[GH-API]`
- 作者の振り返り「6 Years Building Video Players. 9 Billion Requests. Starting Over.」: "**Maintaining web components alongside a React library required constant coordination.** The Maverick framework (our signals library) added mental overhead for contributors. They had to learn a bespoke system before they could help." スロットについて: "We had a slots prop on the React side, but that's not the same as complete control of source. On the Web Component side, we avoided Shadow DOM to reduce friction for developers, which meant no slots at all. Users wanted to swap individual controls into our skins but couldn't. Build from scratch or accept the defaults."(コード例のコメントは "74 other slots positions...")。v10 の方針: "Components that feel native to each framework rather than web components shoehorned in." https://www.mux.com/blog/6-years-building-video-players-9-billion-requests-starting-over `[抜粋]`
- Mux の告知: "**Framework-native, not framework-wrapped.** The React version uses hooks and render props because it's built in React. The Vue version will use composables. No more web component friction when you don't want it." 体制: "We're a small team — five engineers at most on any given day, all with other responsibilities." https://www.mux.com/blog/five-players-one-future-how-we-re-building-video-js-v10 (本文を取得)
- 複数フレームワークを保つ手段: "we've built a **custom compiler** that translates skins from a lingua franca (React + Tailwind) into any combination of JavaScript and CSS frameworks." 現状の対象は "React and HTML, with our sights on Svelte, Vue, and eventually React Native"。 https://www.mux.com/blog/videojs `[抜粋]`
- 現状: `video.js` / `@videojs/react` / `@videojs/html` 10.10.0(2026-12-17)`[npm]`。移行ガイドは "Neither @vidstack/react nor @videojs/react registers custom elements" と書く。 https://videojs.org/docs/framework/react/guides/migrate-from-vidstack `[抜粋]`
- Media Chrome(Web Components)も README で Video.js へ誘導している。同 README は Web Components を React で使う不便を自ら書く: "it can sometimes be a bit clunky to work with Web Components in React, and some things just don't feel idiomatic to the framework ... To help with this, we've published some React wrapper components"。`[GH-API]` muxinc/media-chrome README

**FullCalendar(Adam Shaw)** — v7 で React 版を Preact のコネクタから React の実装へ作り直した。作者が Issue に残した工数の記録: "Refactor package structure to accommodate React-only rendering without Preact (**unplanned, actual: 12**)"、"Preact package @fullcalendar/preact (unplanned, actual: 2)"、"Restore Angular support (actual: 2)"、"Vue use hooks (estimate: 1 day, actual: 1 day)"、"Full docs & upgrade guide text (**estimate: 5 days, actual: 19 days**)"、"Implement a Tailwind-version of the classic-theme (unplanned, actual: 10 days)"、"Fix new CSS techniques for web-component shadow DOM (estimate: 1 day, actual: 1 day)"。 https://github.com/fullcalendar/fullcalendar/issues/7907 `[抜粋]`
- 読み取れる事実: 1 人の保守者にとって、ラッパーの追加そのもの(1〜2 日)より、**描画層の作り直し(12 日)と文書(19 日)とテーマ(10 日以上)**のほうが重かった。

### 6.4 「片方のフレームワークだけ進む」

**Headless UI(Tailwind Labs)**

- React は v2(2.2.10、2026-04-07)。Vue は 1.7.23(2024-09-09)のまま。`[npm]`
- Adam Wathan の発言(Discussion に利用者が転記したもの。原典は X の投稿で、本調査では原典を取得していない): "Headless UI v2 for Vue I just don't have a good answer for — I think we should do it but our plate is already full for the rest of the year with Tailwind CSS v4.0 related projects so I just don't really know yet what we're going to do." https://github.com/tailwindlabs/headlessui/discussions/3213 、 https://github.com/tailwindlabs/headlessui/discussions/3426 `[抜粋]`
- 利用者の質問「Future plans for Vue」(2024-10)には +1 が並び、別の利用者が "No plans for 2024" と要約している。 https://github.com/tailwindlabs/headlessui/discussions/3541 `[抜粋]`

**Floating UI(atomiks)**

- メンテナの返答(2024-08-19): `@floating-ui/components` は当初 "a vanilla JavaScript foundation" を意図したが、今は `@floating-ui/react` になった("it's React-only")。"**I don't have any intention to work on vanilla libraries like tippy.js again or make @floating-ui/react framework-agnostic at this point though** ... Sorry!" https://github.com/floating-ui/floating-ui/discussions/3008 `[抜粋]`
- 現状: 位置決め(core / dom / vue)は 2026-12-18 に更新、`@floating-ui/react` は 2026-07-11 が最後。`[npm]` ドキュメントは "Base UI is a new component library built with @floating-ui/react, developed by one of its authors" と Base UI へ案内する。 https://github.com/floating-ui/floating-ui/commit/27c587e01ff727e464850a8f6932ffa219b01c24 `[抜粋]`

**Clerk Elements** — Next.js App Router 専用のまま他フレームワークへ広がらず、Core 3 で非推奨(3.1 節)。

### 6.5 「保守をやめた」「コミュニティへ移した」

**Supabase Auth UI**

- README の告知: "As of 7th Feb 2024, this repository is no longer maintained by the Supabase Team. **At the moment, the team does not have capacity to give the expected level of care to this repository.** We may revisit Auth UI in the future but regrettably have to leave it on hold for now as we focus on other priorities such as improving the Auth Helpers and advanced Auth primitives." 続けて "we will move bulk of the Auth UI to Supabase-Community"。 https://github.com/supabase-community/auth-ui `[抜粋]`
- 現状: リポジトリは `supabase-community/auth-ui`、**archived = true**(最終 push 2025-10-23)`[GH-API]`。npm は react / svelte / solid とも 2024-01-04 が最後。`[npm]`
- README は設計の意図も書いていた: "Auth UI is kept deliberately separate from @supabase/auth-helpers so that developers can migrate away from pre-built UI components as their UI system naturally matures."

**Splide(Naotoshi Fujita)**

- コア 4.1.4(2022-11-09)、ラッパー `react-splide` 0.7.12 / `vue-splide` 0.6.12 / `svelte-splide` 0.2.9(いずれも 2022-09-30)が最後。`[npm]` リポジトリは archived ではなく、最終 push は 2024-07-08。`[GH-API]`
- 「Version 5 Notes」の Discussion がピン留めされているが、その本文は取得していない。保守停止の告知は見つけられなかった。 https://github.com/Splidejs/splide/discussions `[抜粋]`

**Embla Carousel(David Jerleke)**

- 安定版 8.6.0 は 2025-04-04。v9 は 2026-01-20 に rc01、現在 rc04。`[npm]`、 https://github.com/davidjerleke/embla-carousel/tags `[抜粋]`
- 利用者の Discussion「V9 progress」(2026-06-29): 進みが遅いことへの懸念。別の利用者の返信: "I really hope there will be more sponsors to help the project owner make Embla his main job."(保守者本人の発言ではない) https://github.com/davidjerleke/embla-carousel/discussions/1361 `[抜粋]`
- Angular は公式に持たず、README が第三者のラッパーへリンクする。`[GH-API]` README

**Melt UI** — README: "We work on this project on a volunteer basis in our free time." 旧 `@melt-ui/svelte` は 2025-03 が最後、次世代 `melt` は 0.44.0(2026-01-04)が最後。 https://github.com/melt-ui/next-gen `[抜粋]`、`[npm]`

### 6.6 コア + アダプタを続けている側の記述

**TanStack(Tanner Linsley)**

- ライブ配信での発言(YouTube の文字起こしの抜粋。自動文字起こしで誤記あり): "we build all of our libraries agnostic. So every single one of our libraries has just a TypeScript core where a bulk of the logic lives ... and then from that core we extend out into individual adapters." 数: "13 of our libraries support React, five of them support P[re]act, seven support Vue, Angular has seven, Solid has 12, S[velte] has seven, we even support Q[w]i[c]k and Lit and Alpine apparently for a couple of them." アダプタの薄さ: "**some of them the framework adapters are like 30 lines long. It's literally just wiring up our reactivity model inside of our core to ... the reactivity model of whatever the UI library**"。ただし "some of them are a little more involved like with TanStack Router ... it's not just a one-liner. We have to write hooks." 理由は 2 つ: 分離が良いコードを促す、"no software is immortal"。 https://www.youtube.com/watch?v=AQOPaHHYQFk `[抜粋]`
- Dominik Dorfmeister(TanStack Query のメンテナ)のポッドキャストの要約 `[二次]`(要約者は第三者): "Framework adapters live or die on community" / "When considering a new adapter, the main thing they look for is whether there's a community willing to maintain it together with them — not everyone on the team is an expert in every framework." 体制は "over 20 maintainers working regularly across the libraries"。 https://neciudan.dev/takeaways/tanstack-query-at-scale-with-dominik-dorfmeister
- 事実の対比: TanStack は 1 人保守ではない(コア保守者 13〜20 人超 `[二次]`、企業スポンサーつき)。それでも 2.1 節のとおりアダプタの版はそろっていない。

**Zag.js / Ark UI(Segun Adebayo)**

- 「The future of Chakra UI」: 要件として "Framework agnostic: Chakra UI is a multi-framework library ... any solution we build has to be framework agnostic." 方式: "State machines: Model component logic once, re-use everywhere." / "Headless UI components: Framework specific wrappers for the state machines. Think Radix UI for all frameworks." 原則: "most components should function similarly regardless of the framework"。 https://www.adebayosegun.com/blog/the-future-of-chakra-ui `[抜粋]`
- Chakra UI v3 の告知: "It's an Herculean task to design the foundations of Chakra UI in a way that is framework agnostic and entirely built on statecharts. This hadn't been done before and took a lot of time to get that stable." https://chakra-ui.com/blog/announcing-v3 `[抜粋]`

**Uppy(Transloadit)** — Uppy 5.0 で、フレームワーク別の旧コンポーネント(`<DragDrop />` `<ProgressBar />`)を削除し、ヘッドレスコンポーネントとフックへ置き換えた("were removed in Uppy 5.0. Use the headless `<Dropzone />` component or the `useDropzone` hook instead")。共有 UI の `@uppy/components` を各ラッパーが使う。理由を述べた告知(ブログ)は取得していない。 https://uppy.io/docs/react `[抜粋]`

**Tiptap** — UI を npm で配らず、CLI のコピーで配る(4.3 節)。UI Components の文書には "We're currently working on upgrading support for React 19 ... the UI Components work best with React 18" という追随遅れの注記がある(旧版のページ)。 https://tiptap.dev/docs/ui-components/getting-started/overview `[抜粋]`

### 6.7 そもそもラッパーを持たない / 他人に任せる

- **Tabulator**: 素の JS だけ。フレームワークとの併用は文書で案内する。`[GH-API]` README
- **Sonner**: 本体は React だけ。Vue(`vue-sonner` 2.1.0)・Svelte(`svelte-sonner` 1.2.3)・Angular(`ngx-sonner` 4.0.0)は**別の作者の別リポジトリ**(xiaoluoboding/vue-sonner、wobsoriano/svelte-sonner)。`[npm]`、`[GH-API]`
- **Lexical**: 公式は React だけ。Vue・Svelte は第三者。`[npm]`
- **CodeMirror / Monaco / Quill / MapLibre**: コアだけを配り、ラッパーは第三者。第三者のラッパーには更新の止まったものがある(`vue-codemirror` 2022-08、`react-quill` 2022-08)。`[npm]`
- **auto-animate**: 1 つの関数を核に、"You can use it with Vue, React, Solid or any other JavaScript application"。`[GH-API]` README(各フレームワーク用の束縛の中身は未確認)

### 6.8 実例から読み取れる傾向(事実の要約。評価は加えない)

1. フレームワーク別ラッパーの**打ち切りは実際に起きている**: Swiper(Angular・Svelte・Solid)、Algolia(Angular)、Supabase Auth UI(全部)、Headless UI(Vue が旧版のまま)、Clerk Elements、Shopify Polaris React。
2. 打ち切りの理由として当事者が書いているのは、**フレームワーク側の破壊的変更への追随**(Algolia)と**手が足りない**(Supabase、Tailwind Labs)。
3. Web Components への集約は 2 方向の事例がある: 寄せた(Swiper、Shopify Polaris、Shoelace 系)/ 離れた(Vidstack → Video.js v10。Swiper も React・Vue の公式コンポーネントは残した)。離れた側の理由は React との協調の手間、スロットの制約、TypeScript・SSR・イベントの扱い。
4. コア + アダプタを続けている側は、**アダプタを薄く保てること**(TanStack は 30 行程度のものがあると述べる)と、**アダプタごとの保守者がいること**を条件に挙げる。
5. 1 人保守で複数フレームワークを配り続けている例(FullCalendar、Embla、Swiper)は、いずれも**素の JS のコア**を持ち、ラッパーは薄い。FullCalendar の工数記録では、ラッパーよりも描画層の作り直し・文書・テーマが重かった。
6. ラッパーを持たずコアだけを配る例では、**第三者のラッパーが止まる**ことがある。

---

## 実測で確かめるべき点

机上の調査では決まらず、手を動かして確かめる必要があるもの。

1. **prop getter 型のコア(Zag.js 風の `connect` / Autocomplete 風の `getXxxProps`)を自作した場合の、アダプタ 1 つあたりの行数と保守量**。TanStack の「30 行」は反応性の束縛だけの話で、ファイル一覧・ゴミ箱・履歴・検索のような複合 UI で同じ薄さになるかは分からない。
2. **JSX プラグマ非依存の共有 UI(InstantSearch の `createComponent({ createElement, Fragment })`)を React・Vue・Preact で実際に使い回せるか**。Vue 側は `renderCompat` という変換が要るとあり、その複雑さは文書から読み取れない。
3. **内部に Preact を抱えた素の JS ウィジェット**へ、利用者の React / Vue / Svelte のコンポーネントを差し込めるか(Autocomplete の `renderer` 差し替えと同じ手が、行のレンダラや右クリックメニューで通用するか)。
4. **shadcn 互換のレジストリを 1 つ立て、React 版・Vue 版・Svelte 版の 3 つの CLI から読めるか**(スキーマの URL が別なので、item の定義を 3 組持つ必要があるかどうか)。
5. **レジストリ方式での更新の伝播**: 利用者が編集したファイルへ `add --diff` を当てたときに、配布側の修正だけを取り込めるか。導入時の版を記録する仕組みを配布側が足せるか。
6. **Web Components を React 19 / Vue 3 / Svelte 5 / Angular で使ったときの型・イベント・SSR**。Swiper の Issue #6466 と Media Chrome の README が挙げる不便が、現行のフレームワークの版でどこまで残っているか(Part A の担当範囲と重なる)。
7. **OpenAPI 文書からの生成クライアント(Hey API / orval / openapi-fetch)の出力の大きさと、サーバーの型変更からの追随の手順**。Hono の `hc` は生成が要らないが、型を外部の利用者へ配る経路(型だけの npm パッケージ)が成り立つか。
8. **`@hono/zod-openapi` と `hc` の併用時の型検査の時間**(公式 README が遅くなりうると注意している)と、列挙型のクエリの型が広がる件(Issue #831)が現行版で直っているか。
9. **AGPL-3.0 のコードを「コピーさせる型」で配ったときの扱い**。利用者のリポジトリへソースが入るので、npm 依存として配る場合と条件が変わりうる(法的な確認が要る。本調査の範囲外)。
10. **data 属性 + CSS 変数だけで、どこまでの見た目の変更に耐えるか**(Uppy のヘッドレスコンポーネントの型)。構造を変えたい利用者がどの程度いるかは利用者に聞かないと分からない。

## 確かめられなかったこと

- **Strapi の「ヘッドレス CMS」の定義ページ**。取得していない。
- **TanStack Virtual の公式の対応フレームワーク一覧ページ**。npm のパッケージの実在だけを確かめた。
- **TanStack Table の「Octane」アダプタ**の npm パッケージ名と実在。告知ブログの抜粋に名前が出るだけで、npm では確かめていない。
- **Tanner Linsley 自身が書いた、アダプタ保守の負担についての文章**。見つけたのはライブ配信の自動文字起こしの抜粋と、Dominik Dorfmeister のポッドキャストの第三者による要約だけ。
- **Swiper が Angular・Svelte・Solid のコンポーネントを削除した理由**、および **React・Vue の「削除予定」の告知を取り下げた理由**を、作者が述べた文章。見つけられなかった。
- **Adam Wathan の Headless UI Vue についての発言の原典**(X の投稿)。GitHub の Discussion への転記だけを確認した。
- **Uppy 5.0 でヘッドレスコンポーネントへ移した理由を述べた公式ブログ**、および **Angular 版にヘッドレスコンポーネント・フックがあるか**。
- **Headless UI v2・Reka UI・Angular CDK のカスタマイズの API の型**を公式ページで確かめていない。Reka UI が Radix Vue の改名であること、Kobalte の対象が SolidJS であることも、公式ページの文面では確かめていない(npm の版と公開日だけ)。
- **shadcn-vue と Reka UI の関係**、**shadcn-svelte と Bits UI の関係**(後者は二次情報だけ)。
- **shadcn 公式の「How do I pull upstream updates in an Open Code approach?」の本文**。見出しだけを確認した。
- **Magic UI・Aceternity など個別の第三者レジストリの現状**。
- **Mapbox GL JS / MapLibre / Milkdown / Editor.js / Quill / Monaco / CodeMirror のカスタマイズの API の詳細**。npm と README の一部だけを確認した。Quill が保守停止かどうかの告知も確認していない(npm の最終公開が 2024-11-30、最終 push が 2025-07-25 という事実だけ)。
- **Stripe Elements の公式ラッパーが React 以外にあるか**。
- **Supabase Auth UI のカスタマイズの API**(テーマと appearance)の詳細。
- **Splide の「Version 5 Notes」の本文**と、保守の現状についての作者の記述。
- **Kiota と orval の公式ドキュメント**。版と、第三者の比較表だけを確認した。
- **`instantsearch-core` の npm の版**。
- **Embla Carousel の保守者本人が保守の負担について書いた文章**。見つけたのは利用者の発言だけ。
- **BlockNote のライセンスの内訳**(MPL-2.0 以外の部分)。
- 1 節・3 節の多くは検索結果が返したページ本文の抜粋(`[抜粋]`)で確認しており、ページ全体を読んだのは Martin Fowler サイトの記事、Algolia の Angular 非推奨化のブログ、Mux の「Five players, one future」の 3 つだけ(いずれも関連する箇所の抽出)。
