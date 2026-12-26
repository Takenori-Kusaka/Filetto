# Part A: Web Components(カスタム要素 + Shadow DOM)方式の事実と制約

- 確認日: すべて 2026-12-26(この文書の各 URL は同日に取得・照会した。個別に書いていない行も同じ)
- 出所の種類の印: 【一次】公式ドキュメント・仕様・リポジトリ・npm レジストリ・MDN browser-compat-data(BCD)・当事者のブログ / 【二次】第三者の記事・検索結果の要約のみ
- 版の数字は npm レジストリ(`https://registry.npmjs.org/<pkg>`)の `dist-tags.latest` を 2026-12-26 に照会した値
- ブラウザの対応版は BCD の main ブランチ(`https://github.com/mdn/browser-compat-data`)の JSON を直接読んだ値
- 採否の推奨は書いていない

---

## 1. Svelte 5 で Web Components を作る場合の制約

出所: 公式ドキュメントの原文(Markdown)【一次】
https://raw.githubusercontent.com/sveltejs/svelte/main/documentation/docs/07-misc/04-custom-elements.md (公開ページ: https://svelte.dev/docs/svelte/custom-elements )

### 1.1 現行の版
- `svelte` の latest は **5.63.0**(npm レジストリ)【一次】。リポジトリの最終 push は 2026-12-26(GitHub API)。

### 1.2 基本の仕組み(原文に即して)
- コンパイラのオプション `customElement: true` でコンポーネントをカスタム要素へコンパイルする。タグ名は `<svelte:options customElement="my-element" />` で指定する。
- タグ名を省いた内側のコンポーネントは通常の Svelte コンポーネントとして使える。利用側は静的プロパティ `element`(カスタム要素のコンストラクタ)を使って後から名前を付けられる: `customElements.define('my-element', MyElement.element)`。→ **利用側がタグ名を決められる経路が公式にある**(7 節の名前の衝突に関係)。
- props は DOM 要素のプロパティとして公開され、可能な場合は属性としても読み書きできる。
- **props は明示的に列挙する必要がある**。`let props = $props()` のように受けると、コンポーネントのオプション `props` で宣言しない限り、Svelte はどの props を DOM のプロパティとして公開するか分からない。
- ホスト要素は `$host` ルーンで取得する。公式の例は `$host().dispatchEvent(new CustomEvent(type))` によるイベントの送出( https://raw.githubusercontent.com/sveltejs/svelte/main/documentation/docs/02-runes/08-$host.md )【一次】。
- スロットは `<slot />` をそのまま使う(v5 の移行ガイド: 「カスタム要素では従来どおり `<slot />` を使う」 https://raw.githubusercontent.com/sveltejs/svelte/main/documentation/docs/07-misc/07-v5-migration-guide.md )【一次】。

### 1.3 ライフサイクル(原文の要点)
- カスタム要素は**ラッパー方式**。内側の Svelte コンポーネントは自分がカスタム要素であることを知らない。
- 内側のコンポーネントは要素の生成時には作られず、**`connectedCallback` の次の tick** に作られる。DOM へ挿入する前に代入したプロパティは一時保存され、生成時に設定される。
- **export した関数は、マウント後でないと呼べない**(挿入前の呼び出しは効かない)。必要なら `extend` オプションで回避する。
- 生成・更新は次の tick に Shadow DOM へ反映される(即時ではない)。バッチ化のためで、同期的に一時 detach する DOM の移動でアンマウントされない。
- 内側のコンポーネントは `disconnectedCallback` の次の tick に破棄される。

### 1.4 `customElement` のオプション(Svelte 4 以降はオブジェクトで指定可)

| オプション | 内容(原文) |
| --- | --- |
| `tag: string` | 任意。指定すると、**このコンポーネントを import した時点で** document の `customElements` レジストリへその名前で定義される |
| `shadow` | `"none"`: シャドウルートを作らない。**スタイルはカプセル化されなくなり、スロットは使えない** / `"open"`: `mode: "open"` で作る / `ShadowRootInit` オブジェクト: `attachShadow()` へそのまま渡す(例に `mode: 'closed'`、`clonable: true`) |
| `props.<name>.attribute: string` | 属性名。既定は小文字にしたプロパティ名 |
| `props.<name>.reflect: boolean` | 既定では更新した値を DOM(属性)へ反映しない。`true` で反映 |
| `props.<name>.type` | `'String' \| 'Boolean' \| 'Number' \| 'Array' \| 'Object'`。属性値→prop 値の変換と反映に使う。既定は `String` |
| `extend` | Svelte が生成したカスタム要素クラスを受け取り、クラスを返す関数。ライフサイクルの細かい要求や、**`ElementInternals` によるフォーム連携**(`static formAssociated = true`、`attachInternals()`)に使う |

- `extend` の中の TypeScript は制限つき: いずれかの script に `lang="ts"` が要り、**erasable syntax だけ**が使える。script のプリプロセッサは通らない。

### 1.5 「Caveats and limitations」全 8 項目(原文順)
1. スタイルは「scoped」ではなく「**encapsulated**」(`shadow: "none"` を除く)。`global.css` のようなコンポーネント外のスタイルは、`:global(...)` 修飾子つきのものも含め、カスタム要素へ**適用されない**。
2. スタイルは別の .css ファイルへ抽出されず、**JavaScript の文字列としてコンポーネントへインライン化**される。
3. カスタム要素は一般に**サーバーサイドレンダリングに向かない**(JavaScript が読み込まれるまで Shadow DOM が見えないため)。
4. Svelte ではスロットの内容は遅延描画、DOM では**即時描画**。`<slot>` が `{#if ...}` の中にあっても内容は常に生成される。`{#each ...}` の中の `<slot>` で内容が複数回描画されることもない。
5. 非推奨の `let:` ディレクティブは効かない(スロットを埋める親へデータを渡す手段がカスタム要素に無い)。
6. 古いブラウザにはポリフィルが要る。
7. **context**: 1 つのカスタム要素の内側の通常の Svelte コンポーネントどうしでは使えるが、**カスタム要素をまたいでは使えない**(親のカスタム要素で `setContext` したものを子のカスタム要素で `getContext` できない)。
8. **`on` で始まるプロパティ・属性を宣言しない**。イベントリスナとして解釈される(`<custom-element oneworld={true}>` は `addEventListener('eworld', true)` になる)。

### 1.6 コンパイラのオプションとの関係【一次】
出所: https://raw.githubusercontent.com/sveltejs/svelte/main/packages/svelte/src/compiler/types/index.d.ts
- `css` オプションの説明: `'injected'` は「カスタム要素としてコンパイルしたコンポーネントでは、スタイルを**シャドウルートへ注入**する」。「**`customElement` モードでコンパイルするときは常に `'injected'`**」。
- `customElement` は `boolean | ((options: { filename }) => boolean)`(ファイルごとに切り替えられる)。

### 1.7 `shadow: "none"`(ライト DOM)の扱い
- 公式の記述は「シャドウルートを作らない。スタイルはカプセル化されず、**スロットは使えない**」だけ(1.4)。
- スロットを使えるようにする要望は未解決: Issue #8963「Allow slot content in custom elements when shadow root is disabled/false」(2023-07-13 起票、**open**、最終更新 2026-11-24) https://github.com/sveltejs/svelte/issues/8963 【一次】

### 1.8 関連する未解決 Issue(`sveltejs/svelte`、ラベル `custom element`、open は 22 件。GitHub API で 2026-12-26 に照会)【一次】

| # | 起票 | 題 | 関係 |
| --- | --- | --- | --- |
| [#12624](https://github.com/sveltejs/svelte/issues/12624) | 2024-07 | Distinguish between properties and attributes on custom elements | 利用側(Svelte アプリから使う側)のプロパティと属性の区別 |
| [#4168](https://github.com/sveltejs/svelte/issues/4168) | 2019-12 | Allow to specify custom base class for Svelte Components | 基底クラスの指定 |
| [#8988](https://github.com/sveltejs/svelte/issues/8988) | 2023-07 | de-bloating custom-elements by using Constructable Stylesheets | スタイルの注入方式(`<style>` の複製 → adoptedStyleSheets)。open、最終更新 2026-12-18 |
| [#4838](https://github.com/sveltejs/svelte/issues/4838) | 2020-05 | Support two-way-data-binding with custom-input-elements | `bind:` |
| [#8963](https://github.com/sveltejs/svelte/issues/8963) | 2023-07 | Allow slot content ... when shadow root is disabled/false | ライト DOM のスロット |
| [#10871](https://github.com/sveltejs/svelte/issues/10871) / [#15464](https://github.com/sveltejs/svelte/issues/15464) | 2024-03 / 2025-03 | Custom element boolean attribute incorrectly converted to `true` / Boolean Attributes | 真偽値の属性の変換 |
| [#12114](https://github.com/sveltejs/svelte/issues/12114) | 2024-06 | svelte 5 should automatically set converters based on types | `props.type` の自動化 |
| [#8987](https://github.com/sveltejs/svelte/issues/8987) | 2023-07 | context api not working with custom-elements | context |
| [#14704](https://github.com/sveltejs/svelte/issues/14704) | 2024-12 | onclick seems to not be working on web components | イベント |
| [#10093](https://github.com/sveltejs/svelte/issues/10093) | 2024-01 | CSS ::slotted not working with Svelte based custom elements | `::slotted` |
| [#10753](https://github.com/sveltejs/svelte/issues/10753) | 2024-03 | Can't find a way to remove the `svelte-${hash}` css scope | スコープ用クラスの除去 |
| [#15103](https://github.com/sveltejs/svelte/issues/15103) | 2025-01 | Popover inside custom element FOUC issue | FOUC |
| [#15957](https://github.com/sveltejs/svelte/issues/15957) | 2025-05 | Unexpected CSS transitions on mount | マウント時の遷移 |
| [#7379](https://github.com/sveltejs/svelte/issues/7379) | 2022-03 | Custom Elements Hydrated Incorrectly | ハイドレーション |
| [#19022](https://github.com/sveltejs/svelte/issues/19022) | 2026-10 | Object and array props on custom elements are rendered as attributes during SSR | SSR(利用側) |
| [#19010](https://github.com/sveltejs/svelte/issues/19010) / [#16590](https://github.com/sveltejs/svelte/issues/16590) / [#19034](https://github.com/sveltejs/svelte/issues/19034) | 2026-10 / 2025-08 / 2026-10 | スプレッドで渡した props の設定 | 利用側 |
| [#19979](https://github.com/sveltejs/svelte/issues/19979) | 2026-12-23 | Custom element removeEventListener ignores pre-connect and multi-type calls | イベント(ラベルなし、題で検索) |
| [#9149](https://github.com/sveltejs/svelte/issues/9149) | 2023-08 | Support `<template>` as custom element root | — |

- 過去の「ネストした子コンポーネントの CSS が効かない」問題(Svelte 3 期の [#4274](https://github.com/sveltejs/svelte/issues/4274)、[#3520](https://github.com/sveltejs/svelte/issues/3520))は検索で見つかったが、現在の状態(closed かどうか)は API のレート制限で照会できなかった。Svelte 5 の型定義は「カスタム要素ではスタイルをシャドウルートへ注入する」と書く(1.6)。**カスタム要素でない子コンポーネント(別パッケージでビルド済みのものを含む)の CSS がシャドウルートへ入るか**は文書から決まらない → 「実測で確かめるべき点」。

### 1.9 custom-elements-everywhere の Svelte の試験対象
- 試験対象は **Svelte 4.2.19**(Svelte 5 ではない)で 100%( https://custom-elements-everywhere.com/ )【一次】。この試験は「フレームワークからカスタム要素を**使う**側」の試験で、Svelte で**作る**側の試験ではない。

---

## 2. 作る道具の比較

### 2.1 現行の版と保守の状況(npm レジストリ・GitHub API、2026-12-26)【一次】

| 道具 | npm の latest(公開日) | 保守の状況・備考 |
| --- | --- | --- |
| Svelte(`customElement`) | svelte 5.63.0 | 1 節 |
| Lit | lit 3.3.3(2026-05-14) | lit/lit の最終 push 2026-12-17。BSD-3-Clause。公式サイトに「Lit is now part of the OpenJS Foundation」 https://lit.dev/ 。サイズは公式が「around 5 KB (minified and compressed)」と書く(同) |
| Lit SSR | @lit-labs/ssr 4.1.0(2026-05-14) | `labs` の名前空間のまま。制限は 4 節 |
| Lit の React ラッパー | @lit/react 1.0.8(2025-07-11) | `createComponent()` と `useController()` https://lit.dev/docs/frameworks/react/ |
| Stencil | @stencil/core 4.45.8(2026-12-23) | stenciljs/core の最終 push 2026-12-23。**v5 はリリース候補**(下) |
| Stencil の出力ターゲット | @stencil/react-output-target 1.9.0(2026-12-09)/ @stencil/vue-output-target 0.15.2(2026-12-09)/ @stencil/angular-output-target 1.6.0(2026-11-10)/ @stencil/ssr 0.4.1(2026-12-02) | — |
| Vue `defineCustomElement` | vue 3.5.48(2026-12-18) | 2.4 |
| Solid | solid-element 1.9.2(2026-07-01)/ solid-js 2.0.6(2026-12-20) | 既定は Shadow DOM。`noShadowDOM()` で無効化(README https://unpkg.com/solid-element/README.md ) |
| Preact | preact-custom-element 4.6.0(2025-10-30)/ preact 11.3.0 | リポジトリの最終 push 2026-04-21。`register(Component, 'x-tag', ['attr'], { shadow: true, mode: 'open', adoptedStyleSheets: [], serializable: true })`。**Shadow DOM は opt-in**(既定はライト DOM) https://github.com/preactjs/preact-custom-element |
| FAST | @microsoft/fast-element 3.1.4(2026-11-11) | microsoft/fast の最終 push 2026-12-16 |
| Mitosis | @builder.io/mitosis 0.14.4(2026-11-27) | 最終 push 2026-12-17。2.6 |
| 素の API | — | 依存なし。テンプレート・反応性・属性の変換は自前 |

### 2.2 Stencil の保守(Ionic / OutSystems)
- 公式 FAQ: 「Stencil is an open source project started by the Ionic core team, with contributions also coming from the community」 https://stenciljs.com/docs/faq 【一次】
- Ionic 公式ブログ「**Community Spotlight**: Stencil 5 Release Candidate」。著者の紹介文は「a long-time Ionic user ... and **the community lead contributor to Stencil**」。v5 の内容: 新しい CLI、新しいバンドラ、CSS だけのコンポーネント、signals、reactive controllers、任意のフレームワーク・言語向けのサーバーレンダリング、Vitest・Playwright によるテスト、**Scoped custom element registries の第一級の対応**。 https://ionic.io/blog/community-spotlight-stencil-5-release-candidate 【一次】
- v5 の破壊的変更の議論(2026-02-04 起票、統合テストの削除など): https://github.com/stenciljs/core/issues/6584 【一次】
- リポジトリの所有者は `stenciljs` 組織のまま(GitHub API)。**別組織・財団への正式な移管を告げる一次情報は見つからなかった**(「確かめられなかったこと」)。
- Ionic は 2022 年に OutSystems に加わり、2025-02-11 に商用製品の新規販売を止めた、という記述は【二次】のみ( https://www.edgepedia.org/ionic-mobile-app-framework ほか)。一次の告知ページは取得していない。

### 2.3 Stencil のフレームワーク向けラッパー【一次】
- 「Framework Wrappers は output target として設定し、そのフレームワークで書いたかのようなネイティブのライブラリを出力する」「1 回書けば Angular/React/Vue のライブラリを出力できる」 https://stenciljs.com/docs/overview
- React: 対応は React v17+ / TypeScript v5+ / Stencil v4.2.0+。出力ターゲットと、**`@lit/react` を土台にした最小のランタイム**からなる。イベントとプロパティの JSX バインディング、型と補完、**Next.js などでの SSR**(App Router 向けは `hydrateModule` を指定)。推奨の構成はモノレポ(Stencil のライブラリと React のラッパーのライブラリを別パッケージにする)。 https://stenciljs.com/docs/react

### 2.4 Vue `defineCustomElement`【一次】
出所: https://vuejs.org/api/custom-elements / https://vuejs.org/guide/extras/web-components (原文は vuejs/docs の Markdown を取得)
- オプション: `styles?: string[]`、3.5+ で `configureApp`・**`shadowRoot?: boolean`(既定 `true`。`false` でシャドウルートなし。SFC の `<style>` はカプセル化されなくなる)**・**`nonce?: string`(シャドウルートへ注入する style タグの `nonce` 属性になる)**。3.5+ で `useHost()`・`useShadowRoot()`・`this.$host`。
- SFC は `.ce.vue` で「カスタム要素モード」(`<style>` を CSS 文字列としてインライン化し、シャドウルートへ注入)。
- props: 宣言した props はプロパティとして定義。属性は常にプロパティへ反映、プリミティブ値のプロパティは属性へ反映。`Boolean`・`Number` は属性から自動変換。
- イベント: `emit` はネイティブの `CustomEvent` として送出。引数は `detail` に**配列**で入る。
- スロット: ネイティブのスロット構文だけ。**scoped slots は非対応**。名前つきは `slot` 属性。
- provide / inject: **Vue で定義したカスタム要素どうしの間でだけ**働く。
- 「Tips for a Vue Custom Elements Library」: Vue のランタイムへ依存し、**基準で約 16kb** のサイズ。**個々の要素のコンストラクタを export し、利用者が必要なものを import して望むタグ名で登録できるようにすることを推奨**。全要素を登録する `register()` も合わせて export する例。利用側も Vue なら Vue を externalize できる。
- 「Web Components vs. Vue Components」節(Vue 側の立場。8 節にも再掲): スロットの即時評価が合成を妨げる / Shadow DOM のスコープつき CSS は JavaScript へ埋め込んで実行時に注入する必要があり、SSR ではマークアップの中でスタイルが重複する。

### 2.5 Lit・Stencil・Svelte の比較が載った一次情報
- **custom-elements-everywhere**(フレームワークからカスタム要素を**使う**側の試験)には Lit 3.0.0 と Stencil 4.36.2 も「使う側」として載り、どちらも 100%( https://custom-elements-everywhere.com/ )【一次】。作る側の比較ではない。
- 作る道具どうしの横並びの比較(サイズ・速度)として知られる webcomponents.dev の「All the Ways to Make a Web Component」は、**今回の検索では該当ページを取得できなかった**。検索に出た比較は個人ブログ・集約サイトだけ(例 https://www.pkgpulse.com/blog/lit-vs-svelte-2026 【二次】。数値の測定条件が書かれていないので引用しない)。
- 各公式の自己申告: Lit「約 5 KB」( https://lit.dev/ )、Vue「約 16kb の基準コスト」( https://vuejs.org/guide/extras/web-components )。Svelte・Stencil の公式のサイズの数字は確かめていない。
- 道具を選ぶ軸として一次情報から言えること(事実の整理):

| 軸 | Svelte 5 | Lit 3 | Stencil 4 | Vue 3.5 |
| --- | --- | --- | --- | --- |
| フレームワーク向けラッパーの生成 | 公式には無い | `@lit/react`(React だけ。手書きの `createComponent`) | 出力ターゲットで React/Vue/Angular を自動生成 | 公式には無い |
| SSR(作る側) | 公式が「向かない」と書く | `@lit-labs/ssr`(labs。Shadow DOM を使う要素だけ) | `@stencil/ssr`、hydrate モジュール | 公式が「ネイティブのカスタム要素の SSR は DOM の模擬が要る」と書く |
| ライト DOM | `shadow: "none"`(スロット不可) | `createRenderRoot()` の上書き(SSR は非対応: lit/lit#3080 open) | `shadow: false` / scoped(未確認。文書を取得していない) | `shadowRoot: false` |
| フォーム連携 | `extend` で `ElementInternals` | 素の API を直接 | 未確認 | 未確認 |
| CEM(custom-elements.json)の生成 | アナライザに Svelte 用のフラグは無い(7 節) | `--litelement` | `--stencil`、および Stencil 自身の docs 出力 | 無い |

### 2.6 Mitosis【一次】
- README: 「1 つのコードベースでコンポーネントを書き、React, Vue, Angular, Svelte, Solid, Alpine, Qwik などへコンパイルする」「**ネイティブのフレームワークのコードへコンパイルすることで、Web Components の落とし穴を避ける**」「コントリビュータを積極的に募集している」 https://github.com/BuilderIO/mitosis
- Web Components 方式の対案(各フレームワークのネイティブ部品を 1 つのソースから生成)として位置づけられる。JSX の部分集合で書く。出力先ごとの成熟度(Beta など)の現行の表は取得できなかった(フォークの README に古い表があるだけ)。

---

## 3. React とカスタム要素

### 3.1 React 19 より前
- React 19 のリリース記事: 「過去の版では、React は認識できない props をプロパティではなく**属性**として扱ったため、カスタム要素を使うのが難しかった」 https://react.dev/blog/2024/12/05/react-19 【一次】
- Lit の文書「Why are wrappers needed?」: React はカスタム要素を描画できるが、HTML 要素についての前提がカスタム要素では成り立たないことがある。ラッパーは「属性だけでなく**プロパティを設定**する」「**DOM のイベントを React 流のコールバックへ対応づける**」「JSX の**型検査**を正しくする」ためのもの https://lit.dev/docs/frameworks/react/ 【一次】

### 3.2 React 19 での改善【一次】
- 「React 19 adds full support for custom elements and passes all tests on Custom Elements Everywhere」(同リリース記事)
- 戦略(原文):
  - **SSR**: カスタム要素へ渡した props は、型が `string`・`number` のようなプリミティブか値が `true` なら属性として描画する。`object`・`symbol`・`function` のような非プリミティブと値 `false` は**省かれる**。
  - **CSR**: カスタム要素のインスタンスのプロパティと一致する props はプロパティとして代入し、そうでなければ属性として代入する。
- 現行のリファレンス( https://react.dev/reference/react-dom/components の「Custom HTML elements」。原文は reactjs/react.dev の Markdown):
  - ダッシュを含むタグ、または `is` 属性つきの組み込み要素をカスタム要素として扱う。
  - 既定は属性として渡す。文字列でない値は**直列化される**(`[1,2,3]` は `"1,2,3"`)。**プロパティ名が「構築の時点でクラスに現れる」場合に限り**、任意の値を渡せるプロパティとして認識する。
  - イベントは `on` 接頭辞で受けられる。**大文字小文字を区別し、ダッシュもそのまま**書く。
- react の latest は 19.3.1(2026-10-14)。

### 3.3 custom-elements-everywhere の現在の点数【一次】
出所: https://custom-elements-everywhere.com/ (HTML を取得して読んだ。リポジトリの最終 push は 2026-12-18)

| ライブラリ | 試験対象の版 | 点数 | Basic / Advanced | データの渡し方(サイトの説明) |
| --- | --- | --- | --- | --- |
| React | ^19 | 100% | 16/16・16/16 | 実行時の判定。インスタンスにプロパティが定義済みならプロパティ、無ければ属性。イベントは `on` で始まるプロパティで登録(lowercase・camelCase・kebab-case・CAPScase・PascalCase) |
| Vue | ^3.2.38 | 100% | 16/16・16/16 | (Vue の文書: `in` 演算子でプロパティの有無を調べ、あればプロパティ。`.prop` 修飾子で強制) |
| Svelte | **4.2.19** | 100% | 16/16・16/16 | 判定方式。プロパティが定義済みならプロパティ、無ければ属性 |
| Angular | **16.2.10** | 100% | 16/16・16/16 | 既定のバインディング構文は常にプロパティを設定。属性用の構文もある |
| Solid | **1.6.8** | 100% | 16/16・16/16 | JSX の式はカスタム要素ではプロパティ(`prop:`・`attr:` 名前空間)。標準でない名前のイベントは `on:my-custom-event` |
| Preact | ^10.0.1 | 100% | 16/16・16/16 | 実行時の判定。オブジェクト・配列は常にプロパティ |
| (参考)Lit 3.0.0 / Stencil 4.36.2 | — | 100% | — | — |
| (参考)LWC 5.0.0 | — | 89% | 16/16・8/16 | — |

- 注意: **試験対象の版が現行より古い**(Svelte 4、Angular 16、Solid 1.6、Preact 10。現行は Svelte 5.63 / Angular 22.3 / Solid 2.0 / Preact 11.3)。現行の版での点数はこのサイトからは分からない。

### 3.4 React 19 でも残る点
- **SSR では非プリミティブの props が省かれる**(3.2 の原文)。オブジェクト・配列・関数を渡す API は、サーバーの HTML に現れず、クライアントでプロパティとして入る。
- プロパティとして渡るのは「**要素が定義済みで、プロパティがインスタンスにある**」とき。要素の定義(`customElements.define`)が描画より後だと属性(文字列化)で渡る、という帰結が原文の規則から導かれる(実際の挙動は「実測」)。
- **型**: React は未知のタグの型を持たない。利用側で `JSX.IntrinsicElements` を拡張するか、ラッパーを配る(7 節)。
- React Server Components + Declarative Shadow DOM: `@lit-labs/nextjs` の README は「サーバーコンポーネントの中では Lit の深い SSR は**働かない**(RSC のペイロードに `<template>` が含まれ、ハイドレーションの不一致になる)」と書く(4 節)。

---

## 4. SSR / ハイドレーション

### 4.1 Declarative Shadow DOM(`shadowrootmode`)の対応版【一次】(BCD `html/elements/template.json`・`api/ShadowRoot.json`・`api/Element.json`)

| 機能 | Chrome | Firefox | Safari |
| --- | --- | --- | --- |
| `<template shadowrootmode>` | 111 | 123 | 16.4 |
| `shadowrootdelegatesfocus` | 123 | 123 | 18 |
| `shadowrootclonable` | 124 | 125 | 18 |
| `ShadowRoot.clonable` / `serializable` | 124 / 125 | 123 / 128 | 17.4 / 18 |
| `Element.setHTMLUnsafe()`(DSD を含む HTML の動的な挿入) | 124 | 123 | 26 |
| `Element.getHTML()`(シャドウルートの直列化) | 125 | 128 | 18 |

- `innerHTML` は DSD を解釈しない点(`setHTMLUnsafe` が要る)は BCD の機能の分かれ方から読み取れるが、MDN の本文は取得していない。

### 4.2 Lit SSR の状況【一次】
出所: https://lit.dev/docs/ssr/overview/
- 「Library status」: 開発中で、次の制限がある — 非同期のコンポーネントの処理は非対応(lit/lit#2469、**open**)/ **Shadow DOM を使う Lit コンポーネントだけ対応**(lit/lit#3080、**open**)/ 「DSD は全主要ブラウザには未実装」と書かれている(**この記述は古い**。4.1 のとおり 3 エンジンとも実装済み)/ 他のカスタム要素との相互運用のための `ElementRendererRegistry` は議論中。
- 統合: Eleventy プラグイン、Astro、Rocket、**Next.js(`@lit-labs/nextjs` 0.2.4、2025-07-11)**、**Nuxt 3(`nuxt-ssr-lit` 2.0.0、2026-11-10)**。React 向けは `@lit-labs/ssr-react` 0.3.4(2025-12-23)。
- `@lit-labs/nextjs` の README( https://raw.githubusercontent.com/lit/lit/main/packages/labs/nextjs/README.md ):
  - 何もしないと Lit のコンポーネントはサーバーで**浅く**描画される(タグと JSX で与えた属性だけ。Shadow DOM は描画されない)。
  - App Router では、Lit のコンポーネントを **`'use client'` の境界の先**に置く必要がある。初回のページ読み込みではサーバー描画される。
  - **React Server Components の中では深い SSR は働かない**(RSC のペイロードに `<template>` 要素が入り、React のハイドレーションの不一致になる。カスタム要素の定義もクライアントのバンドルに入らない)。

### 4.3 各フレームワークの中で使うときの注意
- **Next.js**: 公式ドキュメントにカスタム要素専用のページは見つけていない。上の Lit の README が App Router での制約の一次情報。`customElements`・`HTMLElement` はサーバーに無いので、要素の定義を import するモジュールはクライアント側に置く(`'use client'`)という説明は【二次】( https://getufy.github.io/flint-ui/guides/nextjs )。
- **Nuxt / Vue**: 既定では、ネイティブでないタグをまず Vue コンポーネントとして解決しようとし、開発時に「failed to resolve component」の警告が出る。`compilerOptions.isCustomElement` で除外する。**ビルドを使う場合はコンパイル時のオプションなのでビルド設定へ渡す**( https://vuejs.org/guide/extras/web-components )【一次】。Nuxt では `nuxt.config` の `vue.compilerOptions.isCustomElement`(nuxt@3.3.0 以降の書き方として https://github.com/nuxt/nuxt/discussions/17263 、UI5 の文書 https://github.com/ui5/webcomponents/blob/main/docs/3-frameworks/03-Vue.md )【二次に近い。Nuxt 公式の設定リファレンスは取得していない】。
- **SvelteKit / Svelte**: Svelte の文書は「カスタム要素は一般に SSR に向かない」(1.5-3)。利用側としては、SSR でオブジェクト・配列の props が属性として描画される未解決 Issue がある(#19022)。SvelteKit の公式にカスタム要素専用の手引きは見つけていない。
- **Vue の立場**: 「ネイティブのカスタム要素の SSR は、Node.js で DOM を模擬して変異後の DOM を直列化するのが普通」( https://vuejs.org/guide/extras/web-components )【一次】

### 4.4 FOUC と `:not(:defined)`
- 定義前のカスタム要素は未定義の要素として描画される(中身のライト DOM がそのまま見える、または空)。`:not(:defined)` で領域を確保・非表示にする手法は【二次】( https://codeharborhub.github.io/tutorials/html/modern-html/web-components-html )。MDN の `:defined` のページは取得していない。
- Svelte では、内側のコンポーネントの生成が `connectedCallback` の次の tick(1.3)なので、定義済みでも 1 tick は空になる。関連 Issue: #15103(Popover の FOUC)。
- DSD で SSR した事例(Lit + Next.js で CLS 0 を達成したという設計システムの当事者の記事): https://www.designsystem.tech.gov.sg/stories/how-sgds-achieved-zero-layout-shift-with-ssr 【一次(当事者)】。サーバーとクライアントの初回描画が一致しないと Lit のハイドレーションが失敗する、と書く。

---

## 5. Shadow DOM とフォーム・アクセシビリティ・フォーカス

### 5.1 対応版の一覧【一次】(BCD)

| 機能 | Chrome | Firefox | Safari | 状態 |
| --- | --- | --- | --- | --- |
| `ElementInternals` | 77 | 93 | 16.4 | 標準 |
| `ElementInternals.setFormValue()`(form-associated) | 77 | 98 | 16.4 | 標準 |
| `ElementInternals.role`(既定の ARIA) | 103 | 119 | 16.4 | 標準 |
| `ElementInternals.states` / `:state()` | 90 / 125 | 126 / 126 | 17.4 / 17.4 | 標準 |
| ARIA element reflection `Element.ariaLabelledByElements` ほか(`ariaDescribedByElements`・`ariaControlsElements`・`ariaActiveDescendantElement`) | 135 | 136 | 16.4 | 標準 |
| `ElementInternals.ariaLabelledByElements` | 135 | 136 | 16.4 | 標準 |
| `ShadowRoot.delegatesFocus` | 53 | 94 | 15 | 標準 |
| **Reference Target** `ShadowRoot.referenceTarget` / `shadowrootreferencetarget` | **152** | 144(**フラグ**) | 26(**フラグ**) | experimental、standard_track: false |

### 5.2 ARIA の ID 参照がシャドウの境界を越えない問題
- `for`・`aria-labelledby`・`aria-describedby`・`aria-controls`・`aria-activedescendant`・`popovertarget`・`commandfor` などの ID 参照は、参照元と参照先が同じツリーにある必要がある。Chrome Platform Status の説明: Reference Target は「`<label for>`, `aria-labelledby`, `popovertarget`, `commandfor` のような ID 属性を、コンポーネントの Shadow DOM の中の要素へ転送できるようにする」 https://chromestatus.com/feature/5188237101891584 【一次】
- **Reference Target が解くのは「外 → 中」の参照**(ホストを指す参照をシャドウ内の要素へ転送)。Interop への提案文は「解くものと解かないものがある」と書く( https://github.com/web-platform-tests/interop/issues/1333 )。「中 → 外」(シャドウ内の要素から外の要素を参照)は ARIA element reflection(`ariaLabelledByElements` など)で扱う領域だが、element reflection がシャドウの境界をどちら向きに越えられるかの仕様上の条件は今回確かめていない。

### 5.3 Reference Target の 2026-12 時点の状況【一次】
- **仕様**: WHATWG の PR はどちらも **open(未マージ)** — whatwg/dom#1353「Add reference target to shadow root」(2025-02-04 起票、最終更新 2026-12-08) https://github.com/whatwg/dom/pull/1353 / whatwg/html#10995「Add reference target」(最終更新 2026-12-17) https://github.com/whatwg/html/pull/10995 。BCD も `standard_track: false`。
- **Chrome**: BCD は Chrome **152** でフラグなし(BCD の PR「Chrome 152 supports `referenceTarget` and `shadowRootReferenceTarget` unflagged」2026-08 マージ https://github.com/mdn/browser-compat-data/pull/30335 )。Chrome Platform Status の API は `is_released: true`、状態の表示は「Origin trial」・マイルストーン 152(**表示が BCD と食い違う**。出荷の段階には Intent のスレッドの URL が入っている)。→ 安定版でフラグなしで動くかは実測で確かめる。
- **Firefox**: 標準への立場は **positive**(mozilla/standards-positions#1035、2025-09-29 に closed・ラベル `position: positive`) https://github.com/mozilla/standards-positions/issues/1035 。実装は 144 からフラグの裏。
- **WebKit**: 立場は**未表明**(WebKit/standards-positions#356 は open で position のラベルなし。最終更新 2026-04-03) https://github.com/WebKit/standards-positions/issues/356 。実装は Safari 26 からフラグの裏。
- **Interop 2026 には入っていない**。Interop 2026 の重点領域の一覧に Reference Target は無い( https://github.com/web-platform-tests/interop/blob/main/2026/README.md )。**Interop 2027 への提案**が open(#1333、2026-09-03 起票。「全ブラウザにフラグの裏の実装がある」「Chromium 152 に Intent to Ship」と書く)。
- 当事者の実測の記事(Chromium 153 で名前・説明・フォーム送信が働いたという報告。141 は非対応): https://neillin.com/en/blog/shadow-dom-reference-target 【二次】

### 5.4 フォーム
- Shadow DOM の中の `<input>` は外の `<form>` の送信に参加しない。カスタム要素自身をフォームへ参加させる手段が form-associated custom elements(`static formAssociated = true` + `attachInternals()` + `setFormValue()`)。3 エンジンとも対応(5.1)。
- Svelte では `extend` オプションで実装する(公式の例がそのまま form-associated の例。1.4)。

### 5.5 フォーカス
- `delegatesFocus`(`attachShadow({ delegatesFocus: true })`、宣言的には `shadowrootdelegatesfocus`)は 3 エンジンとも対応(5.1)。Svelte では `shadow` へ `ShadowRootInit` を渡せる(1.4)ので指定できる。
- `document.activeElement` はシャドウホストを返す、フォーカストラップ(ダイアログ)やロービングタブインデックスをシャドウの境界をまたいで実装する際の挙動、などは今回一次情報を取得していない → 「実測」。

---

## 6. Web Components のカスタマイズ手段

### 6.1 手段の一覧

| 手段 | できること | 制約 | 出所 |
| --- | --- | --- | --- |
| CSS カスタムプロパティ | 継承するので境界を貫通する。色・間隔・フォントなどのトークンを外から渡す | 作者が `var()` で受けた箇所だけ。構造は変えられない | (継承の一般則。Tailwind の議論にも「custom properties inherit down the DOM tree」 https://meefik.dev/2025/03/19/tailwindcss-and-shadow-dom 【二次】) |
| `::part()` | 作者が `part` 属性を付けた要素へ、外から任意の宣言を当てる | **直接の親の DOM からしか見えない**(ネストしたシャドウは `exportparts` で再公開)。`:hover` などは付けられるが、**`:empty`・`:last-child` のような構造の擬似クラスは付けられない**。`::before` は付けられるが `::part()::part()` は不可。part の中の子孫は選べない | MDN https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Selectors/::part 【一次】。Chrome 73 / Firefox 72 / Safari 13.1(BCD) |
| `exportparts` | 内側のシャドウの part を外へ再公開 | 作者側の明示が要る | 同上。Chrome 73 / Firefox 72 / Safari 13.1 |
| スロット(`<slot>`) | 利用者のマークアップを差し込む。差し込んだ内容はライト DOM に残り、**利用者の CSS(Tailwind を含む)が効く** | 即時描画(条件・繰り返しに使えない。1.5-4)。scoped slots に当たる「データを親へ渡す」手段が無い(1.5-5、Vue 2.4) | Svelte・Vue の文書 |
| `::slotted()` | シャドウの中の CSS から、スロットへ入った要素へ当てる | **シャドウの中の CSS でだけ**働く。テキストノードは選べない(要素だけ)。引数は複合セレクタで、スロットへ直接入った要素が対象 | MDN https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Selectors/::slotted 【一次】。Svelte には #10093(`::slotted` が効かない)が open |
| `:host` / `:host()` | シャドウの中から自分のホストを選ぶ | — | MDN(`:host-context` のページの See also) |
| `:host-context()` | ホストの祖先に応じて切り替える | **非推奨**。「CSS WG が仕様から削除した(ベンダーの反対・性能・代替への関心)」。Chrome 54 だけ、**Firefox・Safari は非対応**。代替としてコンテナスタイルクエリを案内 | MDN https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Selectors/:host-context 【一次】、BCD |
| `:state()`(`ElementInternals.states`) | 要素の独自の状態を外の CSS から選ぶ | Chrome 125 / Firefox 126 / Safari 17.4 | BCD |
| 属性・プロパティ・イベント | 挙動の設定、データの注入、通知 | 属性は文字列。プロパティは定義後 | 1〜3 節 |
| Constructable Stylesheets / `adoptedStyleSheets` | 1 枚の `CSSStyleSheet` を複数のシャドウルートと document で共有。後から規則を足せる。**利用者のスタイルシートをシャドウルートへ adopt させる API を作者が用意できる** | Chrome 73 / Firefox 101 / Safari 16.4 | MDN https://developer.mozilla.org/en-US/docs/Web/API/ShadowRoot/adoptedStyleSheets 【一次】、BCD |
| ライト DOM のカスタム要素 | Shadow DOM を使わない。利用者の CSS がそのまま効く | カプセル化なし(利用者の CSS と衝突しうる)。ネイティブのスロット無し | 6.4 |

### 6.2 カスケードの中でのシャドウの位置(`@layer`・`!important`)【一次】
出所: CSS Cascading and Inheritance Level 6 https://www.w3.org/TR/css-cascade-6/ (2.1 Cascade Sorting Order)
- 異なる**カプセル化コンテキスト**に由来する宣言を比べるとき、**通常の規則は外側のコンテキストが勝ち、`!important` の規則は内側のコンテキストが勝つ**。注記: コンテキストに属する通常の宣言は「外側から容易に上書きできる既定値」を置け、important の宣言は「外側から上書きできない要件」を強制できる。
- 帰結: 利用者の `my-el::part(x) { ... }` や `my-el { ... }`(ホストへの指定)は、部品側の `:host { ... }` や内部の通常の宣言に、詳細度に関係なく勝つ。部品側が `!important` を使うと利用者は上書きできない。
- **カスケードレイヤはコンテキストの後で解決される**(コンテキストの比較が先)。レイヤ名はツリーごとで、外のスタイルシートがシャドウの中のレイヤを並べ替えられるかは仕様策定時に議論された論点( https://lists.w3.org/Archives/Public/public-css-archive/2021Jan/0042.html )。現行の規定の細部は取得していない。
- `@scope`: Chrome 118 / Firefox 146 / Safari 17.4(BCD)。Safari には既知の不具合の注記 — **「Safari 27 より前は、スコープの根がシャドウホストの外にあるとき、`@scope` の中の規則がシャドウツリーへスロットされた要素へ適用されない」**(WebKit bug 307238)、26〜26.4 未満は `<input>`・`<textarea>` に適用されない(BCD `css/at-rules/scope.json`)。`@scope` はライト DOM の部品で CSS の漏れを抑える手段になる。

### 6.3 Tailwind との共存
**(a) 利用者の Tailwind のクラスが Shadow DOM の中で効かない**
- 原因は Shadow DOM のスタイルのカプセル化そのもの(document のスタイルシートのセレクタはシャドウツリーの中の要素に一致しない)。WICG の Issue も「Tailwind のようにスコープと相性の悪い道具」を主な動機に挙げる( https://github.com/WICG/webcomponents/issues/909 )【一次】。
- 利用者のクラスが効くのは **ホスト要素自身**と**スロットへ入れたライト DOM**だけ。

**(b) Tailwind v4 を Shadow DOM の中で使う(部品の作者が中で使う / 利用者のシートを中へ入れる)ときの問題**【一次】
- **`@property` はシャドウルートの中では無視される**: tailwindlabs/tailwindcss#15005「@property isn't supported in shadow roots」(2024-11-14 起票、**open**、ラベル `v4`、最終更新 2026-03-30) https://github.com/tailwindlabs/tailwindcss/issues/15005
- 具体的な症状: `box-shadow` 系(`ring`・`shadow`)は複数の変数を並べる構文で、`@property` の初期値に頼るので、シャドウの中では変数が未定義になり**全体が無効**になる( https://github.com/tailwindlabs/tailwindcss/issues/16729 、closed)。`translate`・`rotate`・`border` 系でも同様の報告( https://github.com/tailwindlabs/tailwindcss/issues/15799 、 https://github.com/aidenybai/react-scan/issues/463 )。
- **テーマ変数の `:root`**: v4.0.1(2025-01-29)で「Ensure CSS theme variables are available within shadow roots」(#15975)が入った(CHANGELOG https://github.com/tailwindlabs/tailwindcss/blob/main/CHANGELOG.md )。要望の議論は https://github.com/tailwindlabs/tailwindcss/discussions/15556 (`:root, :host`)。
- v4.1.2(2025-04-03)「Don't rely on the presence of `@layer base` to polyfill `@property`」(#17506)。`@property` 非対応ブラウザ向けのフォールバックの仕組みがあり、Issue では「`@supports` の条件がシャドウでは働かない」ことが指摘されている(#15799)。
- 改善の要望: https://github.com/tailwindlabs/tailwindcss/discussions/19371 「Better support for shadow DOM」。

**(c) 既知の回避策**
1. `@property` の宣言だけを抽出して **document の側(`<head>`)へ置き**、残りをシャドウの中へ入れる(カスタムプロパティの登録は document 全体に効き、値は継承で届く)。#15005 の回避策、Vite のビルド時変換の例 https://meefik.dev/2025/03/19/tailwindcss-and-shadow-dom 【二次】。
   - 副作用: **ホストのページの Tailwind(v3 など)と `@property` の型が衝突**する事例(拡張機能の枠組みで、型つきの `@property` を挿入した結果ホストのページのグラデーションが壊れた) https://github.com/wxt-dev/wxt/issues/1955 【一次(当事者の Issue)】。回避として PostCSS でプロパティ名を付け替えている。
2. コンパイル済みの CSS を文字列として読み、`:root` を `:host` へ置換し、`CSSPropertyRule` の `initialValue` を `:host { --x: 初期値 }` として足してから `adoptedStyleSheets` へ入れる(同ブログ)【二次】。
3. `:host` に不足する変数の初期値を手で書く(`--tw-border-style: solid` など。discussions/15556 のコメント)。
4. Tailwind v3 に留まる(v3 は preflight で `--tw-*` を初期化するので `@property` に依らない。react-scan#463 の記述)。
5. Shadow DOM をやめる(ライト DOM)か、Tailwind を使う部分をスロットへ出す。

### 6.4 ライト DOM の Web Components(「HTML Web Components」)
- 2023 年後半からの流れ。主張の要点: カスタム要素で**既存の HTML を包み**、JavaScript で強化する。Shadow DOM は必須でなく、「最後の手段」。値ではなくマークアップを渡す。
  - Jeremy Keith の引用(「Shadow DOM は ... 完全に避けろとは言わないが最後の手段であるべきだ」)を含む当事者の記事: https://enhance.dev/blog/posts/2023-11-10-head-toward-the-light-dom 【一次(Enhance の当事者)】
  - 一連の記事の一覧(Robin Rendle、Eric Meyer、Jeremy Keith、Jim Nielsen、Chris Coyier ほか): https://www.oddbird.net/2023/11/17/components 、 https://enhance.dev/blog/posts/2023-12-13-web-component-therapy 。Jeremy Keith・Jim Nielsen の原記事そのものは取得していない。
- ライト DOM ではネイティブのスロットが使えない。Enhance は Shadow DOM なしのスロットを独自に実装している(同記事)。Svelte は `shadow: "none"` でスロット不可(1.7)、Vue は `shadowRoot: false`、Preact は既定がライト DOM、Solid は `noShadowDOM()`。
- 文書倉庫のような「アプリ的な UI」(一覧・履歴・検索)は「既存の HTML を包んで強化する」型ではないので、この流れの主張がそのまま当てはまるかは別の問題(事実としての注記)。

### 6.5 open-stylable shadow roots の提案の状況【一次】
- WICG/webcomponents#909「"open-stylable" Shadow Roots」(2020-12-10 起票、**open**(再オープン)、最終更新 2026-04-01)。`attachShadow({mode: 'open-stylable'})` のように、上からのセレクタがシャドウの中へ届くモードの提案。動機に「グローバルなスタイルが深く当たる前提の既存環境」「Tailwind のようなスコープと相性の悪い道具」。 https://github.com/WICG/webcomponents/issues/909
- CSS WG 側: w3c/csswg-drafts#10176「Add an adoptStyles capability in ShadowRoots」(2024-04-04 起票、**open**、最終更新 2025-02-21)。ページのスタイルをシャドウの中から参照・採用する案(`adoptstyles` 属性など)。 https://github.com/w3c/csswg-drafts/issues/10176
- **どのブラウザにも出荷された機能は無い**(仕様・BCD に該当の項目が無いことからの判断。Chrome Platform Status での個別の照会はしていない)。現時点で使えるのは、作者が自分で document のスタイルシートを `adoptedStyleSheets` へ写す実装だけ。

### 6.6 CSP
- Vue: `defineCustomElement` の `nonce` オプション(3.5+)で、シャドウルートへ注入する style タグへ nonce を付けられる( https://vuejs.org/api/custom-elements )【一次】。
- Svelte: スタイルは JavaScript の文字列としてインライン化され(1.5-2)、シャドウルートへ注入される(1.6)。**nonce を付けるオプションは公式の `customElement` のオプションの一覧に無い**(1.4)。注入が `<style>` 要素か `adoptedStyleSheets` かは文書に明記が無い(Issue #8988 が Constructable Stylesheets への切り替えを**要望**として open なので、現状は `<style>` の複製と推測されるが、推測)。→ **`style-src` に `'unsafe-inline'` を含まない CSP の下で動くかは実測**。
- 「`adoptedStyleSheets`(Constructable Stylesheets)と CSSOM 経由の変更は CSP の `style-src` の検査を受けない」という記述は【二次】のみ( https://centralcsp.com/en/docs/web-security/policies/content-security-policy/directives/style-src 、製品の文書 https://developers.vtex.com/docs/guides/vtex-ads-stories-package-content-security-policy — 後者は「Lit の要素は Constructable Stylesheets を使うので `'unsafe-inline'` が要らない。非対応ブラウザ向けには `window.litNonce` に nonce を置く」と書く)。CSP の仕様・MDN での確認は取れていない。
- MDN の `style-src`: インラインの `<style>` と `style` 属性は、`'unsafe-inline'`・nonce・hash のいずれかが無ければ遮断される( https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/style-src )【一次】。
- 別オリジンの API(例 `http://localhost:8787`)への `fetch` は利用者のページの `connect-src` の対象になる(CSP の一般則。Web Components 固有ではない)。

---

## 7. 型定義の配り方とバージョンの共存

### 7.1 Custom Elements Manifest(CEM)【一次】
- 仕様: 「カスタム要素を記述するファイル形式」。JSON Schema として公開。npm の `custom-elements-manifest` は 2.1.0(2024-05-06)。**`package.json` の `"customElements"` フィールドでマニフェストの場所を指す**(ツールが tarball を落とさずに見つけられるように)。 https://github.com/webcomponents/custom-elements-manifest
- 生成: `@custom-elements-manifest/analyzer` 0.11.0(2025-11-04)。専用の解析フラグは **`--litelement`・`--fast`・`--stencil`・`--catalyst`・`--catalyst-major-2`**( https://github.com/open-wc/custom-elements-manifest/tree/master/packages/analyzer )。**Svelte・Vue 用のフラグは無い**(プラグインで拡張はできる)。→ Svelte で作る場合、マニフェストを自動で得る公式の経路は確認できていない。
- CEM から型・エディタ支援を生成する道具(npm レジストリで存在と版を確認):
  - `@wc-toolkit/jsx-types` 1.9.1(2026-12-23)「JSX 環境向けの型を生成」
  - `custom-element-jsx-integration` 1.6.0 / `custom-element-vs-code-integration` 1.5.0 / `custom-element-svelte-integration` 1.2.0 / `custom-element-vuejs-integration` 1.4.0(いずれも 2025-01-20 が最終。後継が `@wc-toolkit/*` と見られるが、移行の告知は確かめていない)
  - `custom-element-react-wrappers` 1.7.3(2025-10-11)「React 互換のラッパーを生成」

### 7.2 各フレームワークの型の拡張点【一次】
| 利用側 | 拡張点 | 出所 |
| --- | --- | --- |
| React(TSX) | `JSX.IntrinsicElements` の拡張(React 19 の型では `React.JSX` 名前空間)。またはラッパーのコンポーネントを配る(`@lit/react` は「JSX の型検査を正しくする」ことを目的の 1 つに挙げる) | https://lit.dev/docs/frameworks/react/ 。React 公式の「カスタム要素の型の付け方」のページは見つけていない |
| Vue(SFC のテンプレート) | **`GlobalComponents` インターフェースの拡張**(JSX の利用者は `JSX.IntrinsicElements`)。Vue 製でないカスタム要素の型の付け方の手順も公式にある(「Non-Vue Web Components and TypeScript」) | https://vuejs.org/guide/extras/web-components |
| Svelte | `svelte/elements` モジュールの **`SvelteHTMLElements` インターフェースの拡張**(`'custom-button': HTMLButtonAttributes` のように要素を足す) | https://raw.githubusercontent.com/sveltejs/svelte/main/documentation/docs/07-misc/03-typescript.md 「Enhancing built-in DOM types」 |
| 素の TypeScript | `HTMLElementTagNameMap` の拡張(`querySelector`・`createElement` の戻り型) | TypeScript の一般則(今回は出所を取得していない) |
| Angular | `CUSTOM_ELEMENTS_SCHEMA`(未知の要素を許す。型検査は付かない) | 今回は出所を取得していない |
| Stencil で作る場合 | 出力ターゲットが各フレームワークのラッパーと型を生成 | 2.3 |
| VS Code | HTML / CSS の custom data(`html.customData`)。CEM から生成する道具が上記 | 今回 VS Code の公式ページは取得していない |

- 帰結(事実の整理): **フレームワークごとに拡張点が別**なので、「どのフレームワークでも補完が効く」状態には、型の宣言ファイルを利用側の種類ごとに用意する(手書きまたは CEM から生成)必要がある。

### 7.3 同じタグ名を 2 回定義できない問題と Scoped Custom Element Registries
- グローバルの `customElements` は 1 つで、同じ名前の再定義は例外になる(Firefox 159 のリリースノートの説明として「`CustomElementRegistry()` で作ったレジストリは `window.customElements` と別で、同じタグ名のカスタム要素が同じページに共存できる」【二次の引用】)。利用者のページに**同じ部品の別の版が 2 つ**載る(例: 利用者のアプリと、その中の別の埋め込みがそれぞれ別の版を import)と衝突する。
- **Scoped Custom Element Registries は 2026-10-27 に 3 エンジンで出そろった**【一次】(BCD):

| 機能 | Chrome | Firefox | Safari |
| --- | --- | --- | --- |
| `new CustomElementRegistry()` | 146 | 159 | 26 |
| `CustomElementRegistry.initialize()` | 146 | 159 | 26 |
| `ShadowRoot.customElementRegistry` | 146 | 159 | 26 |
| `<template shadowrootcustomelementregistry>` | 146 | 159 | 26 |

  - **Interop 2026 の重点領域**に入っている(「Scoped custom element registries」 https://github.com/web-platform-tests/interop/blob/main/2026/README.md )【一次】。
  - 出荷日(Safari 26: 2025-09-15、Chrome 146: 2026-03-10、Firefox 159: 2026-10-27。Baseline Newly available は 2026-10-27)は【二次】( https://www.masturbyte.com/web-platform-october-2026.html 、 https://dev.to/iamprincejkc/stop-prefixing-every-custom-element-name-scoped-registries-are-baseline-1lo2 。web.dev・MDN のリリースノートを引いている)。Safari 26.0〜26.3 では `initialize()` の経路に差があり 26.4 で修正、という注意も同記事【二次】。
  - スコープつきレジストリは `extends`(customized built-in)を拒否する、という記述は【二次】( https://castastrophe.blog/guides/gecko-web-components-rendering )。
  - ポリフィル: `@webcomponents/scoped-custom-element-registry` 0.0.11(2026-11-18)。Lit: `@lit-labs/scoped-registry-mixin` 1.0.4(2025-02-14。説明に「speculative な scoped CustomElementRegistry」とあり、出荷された API との整合は確かめていない)。Stencil 5 RC は「第一級の対応」(2.2)。
  - **限界**: スコープつきレジストリは**シャドウルートの中**(またはレジストリを明示した要素)の定義を分ける仕組み。利用者が document 直下へ `<my-el>` と書く最上位の要素は、依然としてグローバルのレジストリで定義される。最上位のタグの衝突を避ける手段は、(i) 利用者がタグ名を決めて登録する(Svelte の `.element`、Vue の「コンストラクタを export」推奨)、(ii) 定義の前に `customElements.get(name)` を確かめる、(iii) タグ名へ版や接頭辞を入れる、のいずれか。
- customized built-in(`is` 属性): Chrome 67 / Firefox 63 / **Safari は非対応**(BCD `html/global_attributes.json`)。

---

## 8. 実在の製品の例と、採用しない立場の当事者の記述

### 8.1 Web Components で UI を配っている例【一次】(各リポジトリの README・npm)

| 製品 | 作り方・状況 | 出所 |
| --- | --- | --- |
| **Shoelace → Web Awesome** | Shoelace は **sunset**(「開発は行わない。後継は Web Awesome」。npm の最終は 2.20.1、2025-03-11)。Web Awesome は `@awesome.me/webawesome` 3.16.0(2026-12-09)。**Lit** 製、ビルドは esbuild。リポジトリに `webawesome-pro` の語(有償版がある) | https://github.com/shoelace-style/shoelace 、 https://github.com/shoelace-style/webawesome |
| **Shopify Polaris web components** | 2025-10-01 に Polaris Web Components を公開し、**Polaris React は非推奨・アーカイブ**。「どのフレームワークでも、素の JavaScript でも、サーバー描画のサイトでも使える」。Shopify の CDN から配信。型は `@shopify/polaris-types` 2.0.0(2026-10-21)。移行ガイドは「**Shadow DOM のため、`.Polaris-*` クラスを狙う CSS の上書きは効かない**」と書く | https://github.com/Shopify/polaris-react-archive 、 https://shopify.dev/changelog/blog/polaris-unified-and-for-the-web 、 https://shopify.dev/docs/apps/build/app-home/migrate-from-polaris-react |
| **Adobe Spectrum Web Components** | Spectrum デザインシステムの Web Components 実装。`@spectrum-web-components/bundle` 1.12.6(2026-11-09) | https://github.com/adobe/spectrum-web-components |
| **GitHub の要素** | 「GitHub's Web Component collection」。17 個のカスタム要素(auto-check、auto-complete、clipboard-copy など)。小さな振る舞いの要素が中心。最終 push 2026-12-12 | https://github.com/github/github-elements |
| **Salesforce LWC** | Lightning Web Components のエンジンとコンパイラ。最終 push 2026-12-23。custom-elements-everywhere では LWC 5.0.0 が 89% | https://github.com/salesforce/lwc |
| **`<model-viewer>`** | Google の 3D モデル表示の Web Component。`@google/model-viewer` 4.4.0(2026-10-09) | https://github.com/google/model-viewer |
| **Vaadin** | 業務アプリ向けの Web Components 一式。`@vaadin/button` 25.4.1(2026-12-21) | https://github.com/vaadin/web-components |
| **Ionic Framework** | Stencil でコンパイルした Web Components(Stencil の出自。2.2) | https://stenciljs.com/docs/faq |
| **SVAR File Manager**(対照例) | ファイルマネージャの UI だが **Web Components ではなく Svelte のネイティブのコンポーネント**(`wx-svelte-filemanager` 2.6.0、2026-06-03。説明「Easy-to-use Svelte component for adding a file manager」)。React・Vue 版の有無は確かめていない | npm レジストリ |

- Stripe・Google Maps などの埋め込み用カスタム要素、Microsoft Fluent UI Web Components(FAST)、IBM Carbon、SAP UI5 Web Components は今回個別には確かめていない(UI5 は Nuxt の設定の文書だけ参照)。

### 8.2 採用しない立場・距離を置く立場の当事者の記述
- **Svelte の公式ドキュメント**: カスタム要素は「Svelte でないアプリで使うためにコンポーネントを包む有用な方法になりうる」が「重要な違いがある」(1.5 の 8 項目)【一次】。
- **Rich Harris「Why I don't use web components」**(2019、dev.to) https://dev.to/richharris/why-i-don-t-use-web-components-2cia 【一次】。取得できたのは主にコメント欄で、本文の全項目は確認できていない。コメントの引用から分かる論点の見出し: 「props と属性の混同」「Leaky design」「The DOM is bad」「グローバルな名前空間」ほか(番号 6〜9)。著者本人のコメント: 「初期には Shadow DOM こそが Web Components の要点だったが、多くの人が似た理由で手を引いた。Shadow DOM に入れるかライト DOM に入れるかの区別が余分な複雑さを生んだ」。
- **Ryan Carniato「Web Components Are Not the Future」**(2024、dev.to) https://dev.to/ryansolid/web-components-are-not-the-future-48bh 【一次】。取得できた部分の論点: カスタム要素を土台にするので**すべてのインタフェースが DOM を通り、性能のオーバーヘッドがある** / SSR では「DOM の無い場所の DOM のインタフェース」で、サーバー側に標準は無く「結局はもう 1 つのフレームワーク」/ 早すぎる標準化が将来の革新(Resumability、部分ハイドレーションはイベント委譲に依る。Shadow DOM がそれを妨げる)を縛る / 異なるフレームワーク製の部品の混在は JavaScript の量を増やす。
- **Nolan Lawson「Web components are okay」**(2024-09-28、反論) https://nolanlawson.com/2024/09/28/web-components-are-okay/ 【一次】。要点: 性能の指摘は「完全に正しい」(最速を目指すなら DOM ノードを最小にするので Web Components は選べない)/ Web Components は「SSR、アクセシビリティ、場合によっては相互運用すら苦手」で、全フレームワークの置き換えには向かない / 論争は「作るものと制約が違う人どうしのすれ違い」/ 自身の文脈は「クライアント描画、部品のマーケットプレイス、厳格な後方互換、数年〜数十年の保守」。
- **Vue の公式ドキュメント「Web Components vs. Vue Components」**(2.4)【一次】: 「カスタム要素だけを使えば将来に強い、は単純化しすぎ」/ スロットの即時評価 / Shadow DOM の CSS を JavaScript へ埋め込む必要と SSR での重複。
- **Mitosis の README**: 「ネイティブのフレームワークのコードへコンパイルすることで Web Components の落とし穴を避ける」(2.6)【一次】。
- **Shopify(採用する側)の代償の記述**: Shadow DOM により既存の CSS の上書きが効かなくなる(8.1)【一次】。

---

## 実測で確かめるべき点
(文書からは決まらず、小さな見本アプリで試さないと分からないこと)

1. **Svelte 5 のカスタム要素の中にネストした通常の Svelte コンポーネントの CSS** が、(a) 同じビルドの中の子、(b) 別パッケージとして事前にコンパイルされた子(`customElement: false` でビルドされた UI ライブラリ)のそれぞれで、シャドウルートへ注入されるか。
2. **Svelte のスタイルの注入方式**(`<style>` 要素か `adoptedStyleSheets` か)と、`style-src` に `'unsafe-inline'` を含まない **CSP の下で動くか**。nonce を渡す手段があるか。インスタンスを多数置いたときの `<style>` の複製の量(Issue #8988)。
3. **`shadow: "none"`** にしたとき: Svelte のスコープ用クラス(`svelte-<hash>`)つきの CSS がどこへ入るか、利用者のグローバル CSS・Tailwind との詳細度の勝ち負け、スロットの代わりに何が使えるか(子要素の扱い)、利用者のフレームワークが子要素を再描画したときに Svelte が描いた DOM と衝突しないか。
4. **React 19 / Vue 3.5 / Svelte 5 / Angular 22 / Solid 2 / Preact 11 の現行の版**から、Svelte 製のカスタム要素へオブジェクト・配列・関数を渡したときの挙動(custom-elements-everywhere の試験対象は Svelte 4・Angular 16・Solid 1.6・Preact 10 で古い)。特に **要素の定義が利用側の初回描画より後**になる場合(動的 import)に、React 19 が属性(文字列化)へ落ちるか。
5. **React 19 の SSR(Next.js App Router)**: サーバーの HTML に出る属性、クライアントでのプロパティの代入、ハイドレーションの警告の有無。`'use client'` の境界と、要素の定義の import の置き場所。Nuxt・SvelteKit でも同じ確認。
6. **内側のコンポーネントが次の tick に生成されること(1.3)の影響**: マウント直後に export した関数を呼ぶ、マウント直後にプロパティを読む、1 tick の空表示(FOUC)、`:not(:defined)` で確保した領域との切り替わり。
7. **Tailwind**: 利用者の Tailwind v4 / v3 のページへ埋め込んだとき、(a) ホスト要素とスロットへ入れた内容にクラスが効くこと、(b) 部品の内部で Tailwind v4 を使う場合の `@property` の欠落(`shadow-*`・`ring-*`・`translate-*`・`border-*`)、(c) `@property` を document 側へ出す回避策が**利用者のページの Tailwind と衝突しないか**。
8. **`::part` と CSS カスタムプロパティでどこまで見た目を変えられるか**: 一覧の行・ゴミ箱・履歴・検索結果のような繰り返し構造で、`::part()` に構造の擬似クラスを付けられない制約(`:nth-child`・`:last-child`)が実害になるか。部品側の `:host` の既定値を利用者の指定が上書きできること(6.2)。
9. **Reference Target**: Chrome の安定版(152 以降)でフラグなしで働くか(BCD と Chrome Platform Status の表示が食い違う)。Firefox・Safari ではフラグの裏なので、**外の `<label for>` や `aria-labelledby` が Shadow DOM の中の検索欄・一覧へ届かない前提**で、スクリーンリーダー(NVDA・VoiceOver)の読み上げを確かめる。
10. **フォーカス**: Shadow DOM の中のダイアログ(削除の確認など)のフォーカストラップ、Esc、`delegatesFocus`、利用者のアプリ側のフォーカス管理(モーダルのライブラリ、ルーターのフォーカス復帰)との干渉。`document.activeElement` がホストを返すことの影響。
11. **イベント**: Svelte 製の要素から `$host().dispatchEvent(new CustomEvent(...))` で出したイベントを、React 19(`onFoo` / `onfoo` / ダッシュつきの名前)、Vue(`@foo`)、Svelte 5(`onfoo`)、Angular(`(foo)`)で受けられる名前の規則。`composed`・`bubbles` の要否。Svelte 側で `on` で始まる prop を宣言できない制約(1.5-8)と、コールバックを prop で渡す設計の可否。
12. **同じ部品の 2 つの版の共存**: 1 ページへ別の版を 2 回 import したときの挙動(`tag` を指定したコンポーネントは import の時点で定義されるので、2 回目は例外になるはず)。`.element` を export して利用者が登録する方式と、Scoped Custom Element Registries(Chrome 146 / Firefox 159 / Safari 26)の中で Svelte 製の要素が動くか。
13. **別オリジンの API**(`http://localhost:8787`)へのアクセス: CORS、資格情報、利用者のページの CSP の `connect-src`、HTTPS のページからの `http://localhost` への接続(混在コンテンツ・ローカルネットワークへのアクセスの許可の扱い)。Web Components 固有ではないが、埋め込みの成立条件。
14. **バンドルのサイズ**: Svelte 5 のランタイムを含む 1 ファイルの大きさ(複数の要素でランタイムを共有できるか、利用側も Svelte のときに重複するか)。Lit・Stencil で同じ UI を作った場合との比較は公開の一次情報が見つからなかった。
15. **型**: Svelte のコンポーネントから `custom-elements.json` と各フレームワーク向けの型(`JSX.IntrinsicElements`・`GlobalComponents`・`SvelteHTMLElements`)を生成できるか(アナライザに Svelte 用のフラグが無い)。手書きの宣言ファイルの保守量。

## 確かめられなかったこと
- **https://svelte.dev/docs/svelte/custom-elements の HTML そのもの**は取得していない(同じ内容の原文 Markdown を GitHub の raw から取得した。main ブランチなので、公開サイトとの差分がありうる)。
- **Stencil の保守主体の正式な移管**(Ionic / OutSystems から別組織・財団へ)の有無。一次情報は「Ionic のチームが始めた」「コミュニティの lead contributor が v5 を主導」「Ionic 公式ブログの Community Spotlight」まで。OutSystems の方針・Ionic の商用製品の販売停止(2025-02-11)は二次情報だけで、一次の告知は取得していない。Stencil 5 の正式版の公開日も未確認。
- **Lit・Stencil・Svelte を横並びに測った一次のベンチ**(webcomponents.dev の記事、js-framework-benchmark)。該当ページを取得できなかった。Stencil・Svelte の公式のランタイムのサイズの数字も未確認。
- **Rich Harris の記事の本文の全項目**と、Jeremy Keith・Jim Nielsen の「HTML Web Components」の原記事(引用・一覧の記事だけ取得)。
- **CSP と `adoptedStyleSheets` の関係の仕様上の根拠**(二次情報だけ)。Lit の公式の CSP の文書(`litNonce`)も取得していない。
- **Reference Target が Chrome の安定版でフラグなしで有効か**(BCD は 152 でフラグなし、Chrome Platform Status は「Origin trial」表示)。Blink の Intent to Ship のスレッドの承認の状況は読んでいない。
- **ARIA element reflection がシャドウの境界を越えられる向き**の仕様上の条件。
- **Scoped Custom Element Registries の出荷日**(版は BCD で確認。日付は二次情報)。Safari 26.0〜26.3 の `initialize()` の差も二次情報。
- **Svelte の Issue #4274・#3520**(ネストしたコンポーネントの CSS)の現在の状態(GitHub API のレート制限で照会できなかった)。
- **Next.js・SvelteKit の公式ドキュメントのカスタム要素向けの手引き**(存在を確認できなかった)。Nuxt の設定は公式の設定リファレンスではなく Discussion と他製品の文書で確認。
- **`:defined`・`HTMLElementTagNameMap`・Angular の `CUSTOM_ELEMENTS_SCHEMA`・VS Code の custom data** の公式ページ(今回は取得していない。一般に知られた仕組みとして表に載せた)。
- **Mitosis の出力先ごとの現行の成熟度**、Lit の `createRenderRoot`・Stencil の `shadow: false` / `scoped` の公式の記述、FAST・Solid 2.0 のカスタム要素まわりの現行の文書。
- **open-stylable shadow roots に対応する実装が Chrome Platform Status に登録されているか**(個別に照会していない)。
- Stripe・Google Maps・Fluent UI・Carbon・UI5 などの個別の製品例の現状。SVAR File Manager の React・Vue 版の有無。
