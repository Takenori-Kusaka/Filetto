# Part C: 組み込み前提の既存製品は、どの方式で配られ、どうカスタマイズさせているか

- 確認日: すべて 2026-12-26。版・公開日・ライセンス・peerDependencies は、断りが無いかぎり npm registry(`https://registry.npmjs.org/<パッケージ名>`)を同日に引いた値。
- 調べ方: Box UI Elements、SVAR、Webix、CKBox、Kendo/Syncfusion/DevExtreme の接続部、Vuefinder、Cubone は担当が直接、公式ドキュメントとリポジトリを取得した。それ以外(ピッカー/アップローダ、検索 UI、文書ビューア、チャット系)は補助の調査エージェント 3 本が公式ドキュメント・リポジトリを取得した結果で、担当は出所 URL を付けて転記した(個々のページを担当が再取得してはいない)。
- 「(二次情報)」は公式以外が出所の主張。「未確認」は確かめられなかったこと(末尾の節に一覧)。
- 採否の推奨は書いていない。

---

## 1. 一覧表

凡例: 配布の形の略号 — **S**=script/CDN で読み込み命令的 API(`mount(el, opts)` 型)、**R**=React コンポーネント、**WC**=Web Components(カスタム要素)、**IF**=提供元がホストするページを iframe で開く、**POP**=ポップアップ窓、**FW**=フレームワーク別パッケージ、**HL**=ヘッドレス層あり、**APP**=単体アプリ(組み込み部品なし)。

### 1.1 ファイルマネージャ・ピッカー・アップローダ

| 製品 | 配布の形 | カスタマイズの API | バックエンド接続 | ライセンス / 保守 | 出所 |
| --- | --- | --- | --- | --- | --- |
| **Box UI Elements** | R(npm `box-ui-elements` 28.1.0)+ S(Box CDN の要素別・ロケール別 JS/CSS。`new Box.ContentExplorer().show(folderId, token, {container})`) | オプション(`canUpload` 等の表示フラグ、`logoUrl`、`size`、`defaultView`)、`itemActions`(メニューへ独自アクション)、design tokens による theme(Explorer と Uploader のみ)、イベント(`addListener`)、`requestInterceptor`/`responseInterceptor`、i18n(`language`+`messages` / CDN はロケール別ビルド) | ブラウザから Box API を直接呼ぶ。アクセストークン(文字列か関数)。Token Exchange でダウンスコープ、UI Elements 専用スコープ。CORS の許可オリジンをアプリ設定へ登録 | Box Software License Agreement(OSS ではない)/ 2026-11-18 公開 | 2 節 |
| Box Embed | IF(`https://app.box.com/embed/s/{共有リンク}?view=...`) | URL のクエリ(`view` `sortColumn` `showParentPath` `uxLite` 等)のみ | 共有リンク。利用者は Box へログイン | Box のサービス | https://developer.box.com/guides/embed/box-embed.md |
| elFinder | S(jQuery 1.8+ / jQuery UI 1.9+。GitHub の zip、Packagist、cdnjs。npm の `elfinder` は無関係) | クライアントのオプション、イベント、サードパーティのテーマ(CSS)、コネクタのプラグイン | Client-Server API 2.1(`cmd=open/tree/upload/search…` の JSON)。PHP コネクタ + ボリュームドライバ(Local/MySQL/FTP/SFTP/Box/Dropbox/GoogleDrive/OneDrive)。他言語のコネクタはサードパーティ | BSD 3-Clause / 2.1.70(2026-08-03) | https://raw.githubusercontent.com/Studio-42/elFinder/master/README.md , https://github.com/Studio-42/elFinder/wiki/Client-Server-API-2.1 |
| **SVAR File Manager** | FW: `@svar-ui/svelte-filemanager` / `@svar-ui/react-filemanager` / `@svar-ui/vue-filemanager`(すべて 2.6.0)。各版は別実装で、共通の `@svar-ui/filemanager-store` `-data-provider` `-locales` `lib-state` `lib-dom` に依存(3.1 節) | テーマ(`Willow` 等のラッパー、light/dark)、ロケール、コンテキストメニュー/ツールバー、イベントの傍受(`api.setNext` `api.on/intercept`) | `data` プロパティ + イベント(`onRenameFile` 等)で自前の fetch、または `RestDataProvider(url)` をイベントバスへ挿す | MIT / 2026-06-03 | https://docs.svar.dev/react/filemanager/guides/working_with_server/ , https://raw.githubusercontent.com/svar-widgets/react-filemanager/main/README.md |
| Syncfusion File Manager | S(`@syncfusion/ej2-filemanager` 36.1.30)+ FW(`ej2-react-/angular-/vue-filemanager` は素の JS 版に依存)。ASP.NET Core/MVC・Blazor 版あり | `toolbarSettings.items`、`contextMenuSettings{file,folder,layout}`、Sass 変数 / Theme Studio | `ajaxSettings{url, uploadUrl, downloadUrl, getImageUrl}` が「ファイルシステムプロバイダ」のサービス(Node/ASP.NET/Azure/GoogleDrive/Firebase 等の既製サーバ)を指す | 商用(Community License は条件つき)/ 2026-12-23 | https://ej2.syncfusion.com/documentation/file-manager/file-system-provider |
| DevExtreme FileManager | S(`devextreme` 26.2.3、jQuery)+ FW(`devextreme-react/-angular/-vue` は `devextreme` を peer に取る) | `toolbar.items`、`contextMenu.items`(既定項目名 + カスタム項目)、ThemeBuilder / SCSS 変数 | `fileSystemProvider`: Object(配列)/ Remote(`endpointUrl`)/ Custom(`getItems` `renameItem` `deleteItem` … を関数で実装) | 商用 / 2026-12-17 | https://js.devexpress.com/jQuery/Documentation/Guide/UI_Components/FileManager/Bind_to_File_Systems/ |
| Kendo UI FileManager | S(`@progress/kendo-ui` 2026.4.1214、jQuery 必須)。FileManager があるのは jQuery・Blazor・ASP.NET Core/MVC。React は部品ではなくサンプルのテンプレート、Angular は要望段階 | `toolbar.items`、`contextMenu.items`、`views.grid/list/tree`(内部部品のオプションを通す)、プレビュー枠のテンプレート、`FileManagerCommand` の拡張、ThemeBuilder | `dataSource.transport{read, create, update, destroy}` + `uploadUrl`、`schema` | 商用(ライセンスキー要)/ 2026-12-14 | https://www.telerik.com/kendo-jquery-ui/documentation/controls/filemanager/commands , https://docs.telerik.com/kendo-ui/controls/data-management/filemanager/views |
| Webix File Manager | S(`webix` 11.4.0 の上の Jet アプリ。`webix.ui({view:"filemanager", url})`) | `override: new Map([[既定クラス, 自作クラス]])` で Jet ビューとサービスを継承して差し替え | `url` の既製バックエンド(Go / Node.js 同梱)。`services.Backend` を継承して `files()` 等を上書き可 | 商用 / webix 11.4.0(2026-04-23) | https://docs.webix.com/filemanager__howto.html , https://docs.webix.com/filemanager__whats_new_7_2.html |
| CKBox | S(`https://cdn.ckbox.io/ckbox/<版>/ckbox.js` → `CKBox.mount(el, {tokenUrl})`)+ npm `ckbox` + R(`@ckbox/core` 2.14.1、peer react ^19) | `theme`(別 CSS)、CSS 変数 `--ckbox-action-h/-s` 等(HSL の色相・彩度)、`language`、`dialog` モード、カテゴリアイコンの差し替え | `tokenUrl`(自サーバが JWT を返す)+ `serviceOrigin`(SaaS / EU / オンプレ) | 商用 / 2026-12-08 | https://ckeditor.com/docs/ckbox/latest/guides/configuration/configuration-options.html , https://ckeditor.com/docs/ckbox/latest/guides/configuration/theming.html , https://ckeditor.com/docs/ckbox/latest/guides/frameworks/react-integration.html |
| CKFinder 3 | S(ウィジェット / モーダル / ポップアップ)。クライアントは全配布で共通 | スキン、JS プラグイン(ツールバー・コンテキストメニュー・ダイアログ・テンプレート・ローカライズ) | サーバ側コネクタ(PHP / ASP.NET / Java) | 商用(CKFinder License Agreement) | https://docs.ckeditor.com/ckfinder/ckfinder3 , https://ckeditor.com/docs/ckfinder/ckfinder3-php |
| Vuefinder | Vue 3 コンポーネント(`vuefinder` 4.10.0、peer vue ^3.5.22) | テーマ、ロケール、機能の有効/無効(詳細は未確認) | クライアント側の `driver` が HTTP を呼ぶ。契約は OpenAPI 3.0 で公開。PHP の参照実装あり | MIT / 2026-12-16 | https://raw.githubusercontent.com/n1crack/vuefinder/master/README.md |
| Cubone React File Manager | R(`@cubone/react-file-manager` 1.37.0、peer react >=18) | `primaryColor` `fontFamily` `className` `style` `layout` `language` `permissions` `filePreviewComponent` `formatDate` | `files` 配列 + コールバック(`onCreateFolder` `onRename` `onDelete` `onPaste` …)。I/O は呼び出し側。アップロードだけ `fileUploadConfig`(URL)| MIT / 2026-11-03 | https://raw.githubusercontent.com/Saifullah-dev/react-file-manager/main/README.md |
| Chonky | R(`chonky` 2.3.2) | `defineFileAction`(ツールバー・メニュー・ホットキー)、`i18n`(react-intl)、`darkMode` | 表示層だけ。I/O は呼び出し側 | MIT / npm 最終 2022-01-08、リポジトリ最終 push 2024-01-09(archived ではない。Material UI v4 依存) | https://chonky.io/docs/2.x/ , https://api.github.com/repos/TimboKZ/Chonky |
| Filestack Picker | S(`filestack-js` 4.3.10 / CDN)+ R(`filestack-react` 7.0.1) | `displayMode: inline/overlay/dropPane`、`customText`、`.fsp-picker` 前置の CSS 上書き | Filestack の SaaS。API キー + `security{policy, signature}`、`storeTo` | MIT(クライアント)/ 2026-12-15 | https://www.filestack.com/docs/uploads/pickers/web/ |
| **Uploadcare File Uploader** | **WC**(`@uploadcare/file-uploader` 1.38.0。`<uc-file-uploader-regular/-inline/-minimal>`、`<uc-config>`、`UC.defineComponents(UC)`)+ R(`@uploadcare/react-uploader`)。「アダプタ不要」と README に明記 | `<uc-config>` の属性/プロパティ、`ctx-name` で部品間の状態共有、CSS カスタムプロパティ(OKLCH)、`uc-light`/`uc-dark`、`localeDefinitionOverride`、`headless` | Uploadcare の SaaS(公開鍵) | MIT / 2026-12-22 | https://raw.githubusercontent.com/uploadcare/file-uploader/main/README.md , https://uploadcare.com/docs/file-uploader/styling/ |
| **Uppy** | npm のプラグイン群 + S(CDN の全部入りバンドル。本番非推奨)+ FW(`@uppy/react` `vue` `svelte` `angular`)+ **HL**(ヘッドレスコンポーネントとフック。React/Vue/Svelte) | 既製 Dashboard は `theme` `locale` `inline` 等のオプションのみ(UI は変えられないと明記)。変えたいときはヘッドレス部品(data 属性でスタイル)かフックで自作 | アップローダのプラグイン(Tus / XHR / S3)。リモートソースは `@uppy/companion`(Node >= 22。`companionUrl` `companionAllowedHosts`) | MIT / 2026-12-24 | https://raw.githubusercontent.com/transloadit/uppy/main/README.md , https://uppy.io/docs/companion/ |
| FilePond v5 | **WC**(`<file-pond>`、`defineFilePond()`。`filepond` 5.0.8)。旧 v4 用アダプタ(`react-filepond` 等)は peer が `filepond < 5` | CSS カスタムプロパティ、`part`、`extensions`、内部要素 | `FormPostStore(url)` / `ChunkedUploadStore(url)`、`createStoreExtension` で自作 | MIT / 2026-12-22(5.0.0 は 2026-11-26) | https://raw.githubusercontent.com/pqina/filepond/v5/README.md , https://filepond.com/docs/start-here/framework-integration |
| Cloudinary Media Library / Upload Widget | S(script → `cloudinary.createMediaLibrary` / `createUploadWidget`)。既定はモーダル、`inline_container` でページ内 | `styles{palette, fonts}`、`text`、`language`、`button_class` | Cloudinary の SaaS。`cloud_name`、Upload は `uploadSignature`(関数可) | SaaS | https://cloudinary.com/documentation/media_library_widget , https://cloudinary.com/documentation/upload_widget_reference |
| Dropbox Chooser / Saver / Embedder | S(`dropins.js` + `data-app-key`)。Chooser/Saver は **POP**、Embedder は **IF** | 既製ボタンか自前ボタンか、options のみ(テーマ API の記述は見当たらず) | アプリ登録 + ドメイン登録 | SaaS | https://www.dropbox.com/developers/chooser , https://www.dropbox.com/developers/embedder |
| Google Drive Picker | S(`gapi` の `google.picker.PickerBuilder`)+ **WC**(`<drive-picker>`、`@googleworkspace/drive-picker-element` 0.7.3)+ R(`@googleworkspace/drive-picker-react` 0.2.0 = WC のラッパー)。中身は Google がホストする Picker の iframe | 属性(`client-id` `app-id` `oauth-token`)、子要素 `<drive-picker-docs-view>`、イベント `picker-picked` 等 | OAuth トークン(Google Identity Services)。CSP `frame-src` に `docs.google.com` 等 | Apache-2.0(要素)/ npm 2025-12-09、リポジトリ最終 push 2026-12-17 | https://developers.google.com/workspace/drive/picker/guides/web-component , https://raw.githubusercontent.com/googleworkspace/drive-picker-element/main/packages/drive-picker-element/README.md |
| OneDrive / SharePoint File Picker v8 | **IF / POP**(`{baseUrl}/_layouts/15/FilePicker.aspx` へ設定をフォーム POST。以後 postMessage + MessagePort)。「SDK の導入は不要」と公式ブログ | フォームで渡す設定オブジェクト | ピッカーが `authenticate` コマンドを出し、ホスト側がトークンを返す。全コマンドへ `acknowledge`。AAD アプリ登録 | Microsoft のサービス。v7.2 は更新終了 | https://learn.microsoft.com/en-us/onedrive/developer/controls/file-pickers/?view=odsp-graph-online |
| Microsoft Graph Toolkit(`mgt-file-list`) | WC(`@microsoft/mgt-components` 4.7.0) | 属性、CSS カスタムプロパティ、`<template data-type>` | Graph プロバイダ | MIT / **deprecated。完全退役 2026-08-28、リポジトリ archived** | https://learn.microsoft.com/en-us/graph/toolkit/overview |
| Nextcloud | APP。`@nextcloud/vue` 9.15.0・`@nextcloud/dialogs` 8.0.0(`getFilePickerBuilder`)は Nextcloud アプリ向けの UI Kit。iframe は既定の `frame-ancestors 'self'` で制限 | (アプリ内向け) | 外部クライアントは WebDAV / OCS + アプリパスワード | AGPL-3.0-or-later | https://raw.githubusercontent.com/nextcloud/server/master/lib/public/AppFramework/Http/ContentSecurityPolicy.php , https://raw.githubusercontent.com/nextcloud-libraries/nextcloud-dialogs/main/README.md |
| Filebrowser | APP(組み込み部品の記述なし) | — | — | Apache-2.0 / **本家は 2026-09-01 に archived**(最終 v2.63.23、2026-07-27)。fork の FileBrowser Quantum は保守中(v2.1.1-stable、2026-12-21) | https://raw.githubusercontent.com/filebrowser/filebrowser/master/README.md , https://raw.githubusercontent.com/gtsteffaniak/filebrowser/main/README.md |

### 1.2 検索 UI

| 製品 | 配布の形 | カスタマイズの API | バックエンド接続 | ライセンス / 保守 | 出所 |
| --- | --- | --- | --- | --- | --- |
| **Pagefind**(1.6.0) | 3 系統: Default UI(S。`new PagefindUI({element})`)/ Modular UI / **Component UI(WC。`<pagefind-modal>` `<pagefind-searchbox>` ほか部品タグ。v1.5.0〔2026-04-06〕で追加)**+ **HL**(`pagefind.js` の `search()` `debouncedSearch()`) | Component UI: 属性、`instance` 属性で部品間の状態共有、`<script type="text/pagefind-template">` のテンプレート、`resultTemplate` 関数、CSS 変数 `--pf-*`(ホストに `all: initial`)、`data-pf-theme="dark"`、JS API(`configureInstance` `on('results')` `registerInput/Results`)。Default UI: `processResult` `translations`、`--pagefind-ui-*` | サーバ不要。CLI が出した `/pagefind/` の静的ファイル(索引 + WASM)を取得。`bundlePath`、`mergeIndex` | MIT / 2026-11-01 | https://pagefind.app/llms-component-ui.txt , https://pagefind.app/docs/components/ , https://pagefind.app/docs/api/ , 3.2 節 |
| Meilisearch | `@meilisearch/instant-meilisearch` 0.31.7(InstantSearch の検索クライアント)/ `meilisearch-docsearch` 0.8.1(S の関数 `docsearch({container, host, apiKey, indexUid})` + SolidJS 版 + CDN。WC ではない)/ `docs-searchbar.js` は DEPRECATED / 本体同梱の mini-dashboard は開発時の確認用 | InstantSearch の仕組み。docsearch は CSS(変数・ボタン・モーダルに分割) | Search key または Tenant token(バックエンドで生成、`searchRules` を埋め込む短命トークン) | MIT / 2026-12-21 | https://github.com/meilisearch/meilisearch-js-plugins/tree/main/packages/instant-meilisearch , https://www.meilisearch.com/docs/learn/security/multitenancy_tenant_tokens |
| Typesense | `typesense-instantsearch-adapter` 3.0.4(searchClient の差し替え。CDN 版あり)/ `typesense-docsearch.js`・`-react` 3.4.1(Algolia DocSearch の fork。latest は 2023-10-31、`next` に 5.x) | InstantSearch / DocSearch の仕組み | Search 権限だけの API キーをフロントへ | Apache-2.0(アダプタ)、MIT(docsearch)/ 2026-11-28 | https://github.com/typesense/typesense-instantsearch-adapter , https://typesense.org/docs/guide/docsearch.html |
| Algolia DocSearch(5.3.0) | S(`@docsearch/js`、jsdelivr)+ R(`@docsearch/react`)+ `@docsearch/css` + Composable API 用 `@docsearch/core` `@docsearch/modal` + `@docsearch/sidepanel(-js)`。WC ではない | `transformItems` `hitComponent` `resultsFooterComponent` `translations` `navigator` `transformSearchClient` `theme`、CSS 変数 `--docsearch-*` | `appId` + 検索専用 `apiKey` + `indices`(v5)。Ask AI は Agent Studio | MIT / 2026-12-14 | https://docsearch.algolia.com/docs/packages/overview , https://docsearch.algolia.com/docs/packages/js/api-reference |
| Algolia InstantSearch(概要のみ。別担当) | `instantsearch.js` 5.0.1 / `react-instantsearch` 8.0.1 / `vue-instantsearch` 5.0.1(2026-12-22)。`angular-instantsearch` は npm で deprecated(4.4.3、2024-09-05) | (別担当) | `searchClient` を差し替え可(Meilisearch・Typesense・Searchkit がこの口を使う) | MIT | npm registry |
| Orama | **WC**(`@orama/wc-components` 0.8.1、Stencil 製、`shadow: true`。`<orama-search-box>` `<orama-chat-box>`)+ `@orama/react-components` `@orama/vue-components`(+Angular)= **Stencil の出力ターゲットで生成したラッパー**。別系統に `@orama/ui` 1.5.4(unstyled な React 部品) | プロパティ `themeConfig` `colorScheme` `dictionary` `resultItemRender` `resultMap`、CustomEvent | `index{endpoint, api_key}` または `clientInstance` | Apache-2.0 / wc-components は 2025-06-19 で停止、`@orama/ui` は 2025-12-22 | https://github.com/oramasearch/orama-ui-components/blob/main/packages/ui-stencil/stencil.config.ts , https://www.npmjs.com/package/@orama/wc-components |
| Elastic Search UI(1.24.2) | **HL**(`@elastic/search-ui` コア)+ R(`@elastic/react-search-ui` + `-views`)。WC ではない | `view` の差し替え、`mapContextToProps` | コネクタ(Elasticsearch / Site Search / `ApiProxyConnector`)。自作コネクタの契約は `onSearch` `onAutocomplete` `onResultClick` `onAutocompleteResultClick` | Apache-2.0 / npm は 2025-08-04、リポジトリ最終コミット 2026-11-03 | https://www.elastic.co/docs/reference/search-ui , https://www.elastic.co/docs/reference/search-ui/guides-building-custom-connector |
| Inkeep | S(`@inkeep/cxkit-js`。`Inkeep.ChatButton(config)`)+ R(`@inkeep/cxkit-react`)。**Shadow DOM へ描く** | `baseSettings.theme`(`primaryColors`、`styles:[{type:'link'|'style'}]` で Shadow DOM 内へ CSS 注入)、CSS 変数 `--ikp-*`、`widget.update()` | `baseSettings.apiKey`(SaaS) | 独自ライセンス(IICL v1.1)/ 2026-05-29 | https://docs.inkeep.com/cloud/ui-components/customization-guides/style-components , https://docs.inkeep.com/cloud/faqs/troubleshooting |
| Kapa.ai | S(`<script src=".../kapa-widget.bundle.js" data-website-id data-project-name data-project-color …>`)+ **HL** の React SDK(`@kapaai/react-sdk` 0.18.0。`KapaProvider` + `useChat()` で UI は自作) | `data-*` 属性 / SDK は UI を持たない | SaaS(`integrationId`。API キーを露出しない) | SDK は MIT / 2026-12-10 | https://docs.kapa.ai/integrations/website-widget/installation/nextjs , https://docs.kapa.ai/dev/sdk/ |
| Mendable | R(`@mendable/search`)+ S(unpkg の UMD、`Mendable.initialize({anon_key, type, elementId})`) | `style{darkMode, accentColor}` | `anon_key`(SaaS) | license 欄は空 / npm 最終 2024-04-03 | https://docs.mendable.ai/components/vanilla-js |
| Coveo Atomic / Headless(類例) | **WC**(`@coveo/atomic` 3.69.0。`<atomic-search-interface>`。依存に `lit` と `@stencil/core`)+ `@coveo/atomic-react`(`@lit/react` のラッパー)+ **HL**(`@coveo/headless`) | テーマ CSS、`custom-elements.json` 同梱 | `initialize({accessToken, organizationId})`、`search.proxyBaseUrl` | Apache-2.0 / 2026-12-14 | https://github.com/coveo/ui-kit/tree/main/packages/atomic |

### 1.3 文書ビューア

| 製品 | 配布の形 | カスタマイズの API | 文書の渡し方 | ライセンス / 保守 | 出所 |
| --- | --- | --- | --- | --- | --- |
| **PDF.js**(`pdfjs-dist` 6.5.438) | 3 通り: (i) ビルド済み `web/viewer.html?file=` を **IF** で埋める、(ii) `pdfjs-dist` をライブラリとして使い自前で描く(**HL**)、(iii) `pdfjs-dist/web/pdf_viewer` の部品(`PDFViewer` `EventBus` `PDFLinkService` `PDFFindController`) | (i) は「改変せずそのまま埋めないでほしい。re-skin するか、土台にして作ること」と公式が明記。(iii) は EventBus のイベント(`find` 等) | URL(Range 対応)/ `Uint8Array`。viewer.html は別オリジンのファイルを既定で拒否(`file origin does not match viewer's`)。CORS が要る | Apache-2.0 / 2026-11-01、リポジトリ最終 push 2026-12-25 | https://mozilla.github.io/pdf.js/getting_started/ , 3.3 節 |
| Nutrient Web SDK(旧 PSPDFKit) | npm `@nutrient-sdk/viewer` 1.28.0 + CDN。`NutrientViewer.load({container, document})`。**2024.2 で iframe から Shadow DOM へ移行**(iframe はフォールバック) | `styleSheets:[…]` で CSS を注入し `.PSPDFKit-*` を上書き、`setToolbarItems(fn)`、`ui` オプションのスロット(`preset:'minimal'`) | standalone(WASM): URL / `ArrayBuffer`。server-backed: `documentId` + `authPayload{jwt}` + `serverUrl` | 商用 / 2026-12-17 | https://www.nutrient.io/guides/web/release-notes/2024-2 , https://www.nutrient.io/guides/web/user-interface/ui-customization/introduction/ |
| Apryse WebViewer | npm `@pdftron/webviewer` 12.3.0(静的アセットを自サイトへコピーし `path` で指す)。**v11 から Web Component が既定**、iframe は `WebViewer.Iframe()` | Modular UI を JSON で定義(`UI.importModularComponents`)、`uiConfig`。v12 で Legacy UI(`setHeaderItems`)を削除 | `initialDoc`(URL)+ `licenseKey` | 商用(UI のソース webviewer-ui は公開だが商用ライセンス保有者のみ利用可)/ 2026-11-25 | https://docs.apryse.com/web/guides/web-component-vs-iframe , https://docs.apryse.com/web/guides/get-started/migrating-to-v12 |
| react-pdf(wojtekmaj) | R(11.1.0、peer react ^19)。`<Document file>` `<Page>`。ツールバー等の UI は持たない | 自前で組む | URL / base64 / `Uint8Array`。worker の版を `pdfjs-dist` と一致させる | MIT / 2026-11-14 | https://raw.githubusercontent.com/wojtekmaj/react-pdf/main/packages/react-pdf/README.md |
| @react-pdf-viewer | R(3.12.0) | プラグイン | — | 独自ライセンス / **2026-03-25 に archived**、npm 最終 2023-03-21 | https://github.com/react-pdf-viewer/react-pdf-viewer |
| **EmbedPDF** | 3 層: 完成ビューア = **WC** `<embedpdf-viewer src>`(`@embedpdf/viewer` 3.10.0、CDN script)+ FW ラッパー(`viewer-react/-vue/-svelte/-angular`)/ **HL**(`@embedpdf/core` + プラグイン)/ エンジン(PDFium の WASM) | 要素の `.config{theme, features, icons, commands, layout}`、プラグインを名前で取得(`viewer.get('search')`) | URL(`initialDocuments`)。エンジンは local / cloud | Apache-2.0(core, viewer)/ 2026-12-23 | https://raw.githubusercontent.com/embedpdf/embed-pdf-viewer/main/README.md , https://www.embedpdf.com/docs/headless/react |
| ONLYOFFICE Docs | S(`api.js`)が **IF** を作る(`new DocsAPI.DocEditor("placeholder", config)`、postMessage)+ FW ラッパー(`@onlyoffice/document-editor-react` 2.3.0 / `-vue` / `-angular`) | `editorConfig.customization`(`uiTheme` 等) | `document.url` をサーバ側の文書サービスが取りに来る。`callbackUrl` へ保存状態を POST。`config.token`(JWT)。WOPI も可 | Community は AGPL v3、Enterprise/Developer は商用 / 2026-10-14 | https://api.onlyoffice.com/docs/docs-api/get-started/how-it-works/ , https://raw.githubusercontent.com/ONLYOFFICE/web-apps/master/apps/api/documents/api.js |
| Collabora Online | **IF** + WOPI(discovery XML の `urlsrc`、`access_token` をフォーム POST)+ postMessage API | `css_variables`、UI 部品の表示指定、`Insert_Button` | WOPI ホストを自前で実装(CheckFileInfo に `PostMessageOrigin`) | 未確認 | https://sdk.collaboraonline.com/docs/How_to_integrate.html , https://sdk.collaboraonline.com/docs/postmessage_api.html |
| Google Docs Viewer | **IF**(`https://docs.google.com/gview?url=…&embedded=true`) | なし | 公開 URL | 公式ドキュメントは見つからなかった(二次情報) | https://testiframe.com/blog/embed-pdf-in-html |
| Office Online ビューア | **IF**(`https://view.officeapps.live.com/op/embed.aspx?src=…`) | なし | 公開 URL | SLA の記載なし(二次情報) | https://www.codexworld.com/embed-microsoft-word-excel-documents-in-html-web-page |
| Box Content Preview | S(Box CDN `preview.js`、`new Box.Preview().show(fileId, token, {container})`)+ npm `box-content-preview` 3.178.0 | `header` `logoUrl` `showDownload` `showAnnotations`、`viewers`(ビューア種別ごとのオプション、`enableViewers`/`disableViewers`)、イベント | トークン(文字列か、ファイル別のトークンを返す関数) | Box のライセンス / 2026-12-24 | https://developer.box.com/guides/embed/ui-elements/preview.md , https://raw.githubusercontent.com/box/box-content-preview/master/README.md |

### 1.4 LLM / チャット系の埋め込みウィジェット

| 製品 | 配布の形 | カスタマイズの API | 接続 | ライセンス / 保守 | 出所 |
| --- | --- | --- | --- | --- | --- |
| AnythingLLM embed | S(script 1 行 + `data-embed-id` `data-base-api-url`)。iframe 埋め込みは "work in progress" | `data-*` 属性(色、アイコン、位置、寸法、`data-language`、`data-no-header` 等) | サーバが `Origin` を embed ごとの許可リストと照合 | 未確認 | https://raw.githubusercontent.com/Mintplex-Labs/anythingllm-embed/main/README.md |
| Open WebUI | 公式の埋め込みウィジェットは見つからなかった(根拠は公式リポジトリの利用者の投稿) | — | — | — | https://github.com/open-webui/open-webui/discussions/19887 , https://github.com/open-webui/open-webui/discussions/20495 |
| Dify | S(`window.difyChatbotConfig` + `embed.min.js` が **IF** `#dify-chatbot-bubble-window` を作る)/ 公開 Web アプリの URL を直接 **IF** | CSS 変数 `--dify-chatbot-bubble-button-*`、`containerProps` | `token` + `baseUrl`。入力は GZIP + base64 で URL へ | 未確認 | https://raw.githubusercontent.com/langgenius/dify/main/web/public/embed.js , https://docs.dify.ai/en/use-dify/publish/webapp/embedding-in-websites |
| Flowise | **WC**(solid-element のカスタム要素 `<flowise-fullchatbot>` `<flowise-chatbot>`。`flowise-embed` 3.1.6 を CDN から import し `Chatbot.init({chatflowid, apiHost})`)+ R(`flowise-embed-react`) | `theme{button, chatWindow{…}, customCSS}` | `apiHost` + `chatflowid` | MIT / 2026-04-30 | https://raw.githubusercontent.com/FlowiseAI/FlowiseChatEmbed/main/README.md |
| Chatwoot | S(SDK が **IF** `${baseUrl}/widget?website_token=…` を作る。postMessage) | `window.chatwootSettings`(位置・ロケール・ダークモード等)、`$chatwoot` の API | `website_token`、cookie | 未確認 | https://raw.githubusercontent.com/chatwoot/chatwoot/develop/app/javascript/sdk/IFrameHelper.js |
| Typebot(類例) | **WC**(`@typebot.io/js` 0.10.11。`<typebot-standard>`、`Typebot.initPopup`) | — | `apiHost` | FSL-1.1-ALv2 / 2026-09-14 | https://raw.githubusercontent.com/baptisteArno/typebot.io/main/packages/embeds/js/README.md |
| Botpress / Intercom(類例) | S(`inject.js` + `window.botpress.init` / `window.intercomSettings` + `Intercom("boot")`) | CSS クラスの上書き(Botpress) | SaaS | — | https://botpress.com/docs/webchat/get-started/embedding-webchat , https://developers.intercom.com/installing-intercom/web/installation |

---

## 2. Box UI Elements の詳細

出所(すべて 2026-12-26 に取得):
- https://developer.box.com/guides/embed/ui-elements/installation.md
- https://developer.box.com/guides/embed/ui-elements/explorer.md
- https://developer.box.com/guides/embed/ui-elements/preview.md
- https://developer.box.com/guides/embed/ui-elements/theming-styling.md
- https://developer.box.com/guides/embed/ui-elements/ui-elements-design-tokens.md
- https://developer.box.com/guides/embed/ui-elements/logo.md
- https://developer.box.com/guides/embed/ui-elements/access.md , `scopes.md`
- https://developer.box.com/guides/embed/ui-elements/viewers-and-events.md
- https://developer.box.com/guides/security/cors.md
- https://developer.box.com/guides/embed/box-embed.md
- https://raw.githubusercontent.com/box/box-ui-elements/master/README.md , `src/elements/README.md` , `package.json`
- https://raw.githubusercontent.com/box/box-content-preview/master/README.md
- ページ一覧: https://developer.box.com/llms.txt

### 2.1 配布の形は 2 本立て

README の自己紹介は「React components and framework-agnostic JavaScript libraries」。

**(A) npm の React コンポーネント**
- `npm install box-ui-elements --legacy-peer-deps`(npm では `--legacy-peer-deps` が要ると公式が明記)。
- npm の最新は 28.1.0(2026-11-18)。公式の導入ページの例は 26.3.0 のままで、npm とずれている。
- **peerDependencies が約 70 個**ある(`package.json`)。「ライブラリの重複を防ぐため、peer 依存を手で入れる必要がある」と README に明記。主なもの: `react` / `react-dom` `^18.0.0 || ^19.0.0`、`react-intl >=2.9.0`、`react-router-dom ^5.3.4`、`sass 1.77.6`、`axios`、`formik`、`immutable`、`lodash`、`@box/blueprint-web ^21`、`box-content-preview ^3.90.0`、そのほか `@box/*` が 25 個。
- 公式の導入ページの前提: Node `>=18.18.2 <22.11.0`、React `>=18.0.0 <=19.0.0`。
- スタイルは SCSS。要素を import すると対応する SCSS も読まれるので、**利用側の webpack に sass-loader / css-loader の設定が要る**(README)。
- 一部の要素(ContentPreview、ContentSidebar)はコード分割を使い、利用側の webpack 設定が要る。この 2 つは既定でサイドバーの切り替えに React Router を使う(`routerDisabled` で外せる。将来の major で React Router は削除予定)。
- README が手順として挙げるバンドラは webpack だけ。

**(B) CDN の JS/CSS(フレームワーク非依存)**
- URL の形: `https://cdn01.boxcdn.net/platform/elements/{VERSION}/{LOCALE}/{element}.js` と `.css`。要素は `explorer` `openwith` `picker` `sidebar` `uploader` `preview`。
- 各要素に 2 種類の JS がある。`*.js` は React と ReactDOM を同梱(React を使わないアプリ向け。サイズが大きい)。`*.no.react.js` は同梱しない(ページに React が既にある場合)。
- `*.no.react.js` について公式ページは「React と ReactDOM `>= 16.6` かつ `< 18` を想定」と書いている。npm 版の要求(18 / 19)と食い違っており、どちらが現行の実態かは未確認。
- 使い方:

  ```html
  <link rel="stylesheet" href="https://cdn01.boxcdn.net/platform/elements/{VERSION}/en-US/explorer.css" />
  <div class="container" style="height:600px"></div>
  <script src="https://cdn01.boxcdn.net/platform/elements/{VERSION}/en-US/explorer.js"></script>
  <script>
    var contentExplorer = new Box.ContentExplorer();
    contentExplorer.show(folderId, accessToken, { container: ".container" });
  </script>
  ```

- インスタンスのメソッド(Explorer): `show(folderId, accessToken, options)`、`hide()`(コンテナを空にしリスナを外す)、`clearCache()`、`addListener(event, fn)`、`removeListener`、`removeAllListeners`。リスナは `show()` の前に付ける。
- Content Preview だけは別の SDK(`box-content-preview`、CDN は `https://cdn01.boxcdn.net/platform/preview/{VERSION}/{LOCALE}/preview.js`)があり、自サーバで配ることもできる(ビルドして `/dist` を配信。フォルダ構成を変えてはならず、`third-party` を同じ階層に置く)。

Web Components、iframe、Vue / Angular / Svelte 用のラッパーは、公式ドキュメントにもリポジトリの README にも記述が無い。React 以外のフレームワークでは CDN 版(B)を使う、というのが公式の案内(「React ベースでないアプリ、または自アプリのビルドへ組み込みたくない場合は `*.js`」)。

### 2.2 要素の一覧

公式の一覧(`ui-elements/index`)と README より:

| 要素 | グローバル名(CDN) | 役割 |
| --- | --- | --- |
| Content Explorer | `Box.ContentExplorer` | フォルダの閲覧・検索、リネーム・削除・共有。メタデータビュー(v1 / v2)あり |
| Content Picker | (未取得) | ファイル/フォルダの選択 |
| Content Uploader | (未取得) | 選択またはドラッグ & ドロップでアップロード |
| Content Preview | `Box.Preview`(SDK)/ `Box.ContentPreview`(UI Element のラッパー) | 文書・画像・音声・動画などのビューア |
| Content Sidebar | (未取得) | メタデータとアクティビティフィード |
| Content Open With | (未取得) | 連携アプリで開くドロップダウン |

ほかに Annotations(`box-annotations` を別途入れて Preview へ渡す)と、Box View(Box アカウントを持たない利用者向けのプレビュー)が別ページにある。

### 2.3 カスタマイズ

**(1) 表示フラグ(オプション)** — Explorer の例: `canPreview` `canDownload` `canDelete` `canRename` `canUpload` `canCreateNewFolder` `canShare` `canSetShareAccess`(すべて既定 true)。公式の説明は一貫して「**見た目から隠すだけ**。権限そのものが false でなければ操作は防げない」。つまり UI の出し分けと権限の制御は別の層で、権限はトークン側(2.4 節)で決める。

**(2) 見た目のオプション** — `logoUrl`(各要素の左上。最大 高さ 32px・幅 80px に収める。`"box"` で Box のロゴ)、`size`(`small` / `large`。省略時はコンテナ幅に追従)、`sortBy` `sortDirection` `defaultView`(`files` / `recents` / `metadata`)、`isTouch` `autoFocus`。Preview は `header`(`none` / `light` / `dark`)。

**(3) 独自アクション** — `itemActions` に `{label, onAction(item), type?: 'file'|'folder', filter?(item)}` の配列を渡すと、Explorer と Picker の「More Options」メニューへ項目が足される。ツールバーそのものを組み替える API の記述は見当たらなかった。

**(4) テーマ(design tokens)** — 「Theming & styling」は **Content Explorer と Content Uploader だけ**が対象と明記。`theme` オブジェクトの `tokens` に、平坦な名前(`"body-default-font-size": "14px"`)か入れ子(`Body: { Default: { "font-size": … } }`)で値を渡す。トークンは色(枠・アイコン・アウトライン等)、タイポグラフィ、角丸、余白、影、状態(hover/active/focus/disabled)など。操作できないアイコン(ファイル・フォルダのアイコン)は対象外で、CSS とインライン SVG で差し替える。`theme` を `show()` のオプションと React の props のどちらでどう渡すかの具体例は、取得したページの範囲では確かめられなかった。

**(5) Sass** — npm 版は SCSS を配っており利用側でコンパイルするが、「Sass 変数を上書きしてテーマを作る」という手順の記述は、取得した範囲には無かった。

**(6) イベント** — Explorer: `select` `rename` `preview` `download` `delete` `upload` `navigate` `create`。Preview: `viewer` `load` `navigate` `notification` と、ビューア種別ごとのイベント(`zoom` `resize` `printsuccess` 等。`viewers-and-events` に一覧)。

**(7) 通信の差し込み** — `requestInterceptor` / `responseInterceptor`(内部の XHR は axios。同じ流儀の interceptor)。

**(8) i18n** — npm 版は react-intl。各要素が `language` と `messages` を受け、渡されなければ親アプリの `IntlProvider` を使う。翻訳は `box-ui-elements/i18n/bundles/<ロケール>` として同梱(25 ロケール)。**CDN 版はロケール別のビルド**(URL の `en-US` を `ja-JP` 等へ置き換える。21 ロケール)で、メッセージはバンドルに含まれる。

**(9) Preview のビューア** — `viewers` オプションでビューア種別(`Document` `Presentation` `Image` `Text` `CSV` `Markdown` `MP4` 等)ごとの設定を渡し、`enableViewers` / `disableViewers` / `getViewers` / `prefetchViewers` で出し分ける。**利用者が独自のビューアを登録する API は、取得した README の範囲では確認できなかった**(既存ビューアの有効/無効と設定まで)。`collection` で複数ファイルを左右に送れる。

**(10) キーボード** — Explorer に固定のショートカット(`/` で検索、`Shift+R` でリネーム等)。変更する API の記述は無い。

### 2.4 認証と別オリジン

- **UI Elements はブラウザから Box API を直接呼ぶ**。そのため有効なアクセストークンがクライアントに存在する(`access.md` の冒頭)。
- 渡すのは「トークン」だけで、認証方式(OAuth / JWT)には依らない。React 版は文字列か関数を渡せる。Preview は「トークン生成関数」(単一のトークン、またはファイル ID → トークンの対応を返す Promise)を受ける。
- Explorer の説明には「渡されたトークンは、表示中に失効しないものと仮定する」とある。
- **Token Exchange(ダウンスコープ)**: 親トークンを、最小限のスコープと特定のファイル/フォルダへ絞った子トークンへ交換してからブラウザへ送ることを推奨。UI Elements 専用のスコープがある — 基本スコープ(`base_explorer` 等、要素ごと)+ 機能スコープ(`item_preview` `item_download` `item_rename` `item_share` `item_delete` `item_upload`)。**UI はトークンの権限に合わせてコントロールを自動で出し分ける**(スコープの設計原則: 加法的で、UI の操作 1 つに 1 対 1 で対応し、API を直接叩いても意図以上のアクセスにならない)。
- **CORS**: Box API は `Origin` ヘッダを、アプリの開発者が設定した許可オリジンの一覧と照合する。一覧に無いと HTTP 403(`cors_origin_not_whitelisted`)。**許可オリジンを設定していないアプリは全リクエストが失敗する**。

### 2.5 Box Embed(iframe)との違い

| | UI Elements | Box Embed |
| --- | --- | --- |
| 形 | 自ページの DOM へ描く JS(React) | `<iframe src="https://app.box.com/embed/s/{共有リンク}?…">` |
| 認証 | 開発者がトークンを渡す(Box アカウントの無い利用者も可) | 共有リンク + 利用者の Box ログイン |
| カスタマイズ | オプション、独自アクション、design tokens、イベント | URL のクエリ(`view` `sortColumn` `sortDirection` `showParentPath` `showItemFeedActions` `hidePreviewCloseButton` `uxLite` 等)だけ |
| ホストとの連携 | イベントリスナ | 取得した範囲に postMessage API の記述は無い |
| ほか | — | `allow="local-network-access *; clipboard-read *; clipboard-write *"` が要る(Chrome 142+ / Edge 143+)。フォルダ・ファイル・Hub・Note・App を埋められる。Hub は AI チャットだけの埋め込みモードあり |

---

## 3. 分野ごとの補足

### 3.1 ファイルマネージャ

**「フレームワークごとの版」の作り方は 3 通り観測された**
1. **素の JS 実装 + 薄いラッパー**: Syncfusion(`ej2-react-filemanager` 等が `@syncfusion/ej2-filemanager` に依存)、DevExtreme(`devextreme-react` 等が `devextreme` を peer に取る)、filestack-react、ONLYOFFICE のラッパー。いずれも npm の依存関係から確認した(「ラッパーである」という公式の説明文は未確認)。
2. **フレームワークごとに別実装し、状態と通信の層だけ共有**: SVAR。公式は「All SVAR components are written natively in React, Svelte or Vue … no wrappers」と書く(https://next.svar.dev)。npm の依存関係で裏が取れる — `@svar-ui/react-filemanager` は `@svar-ui/react-core` `react-grid` `react-menu` `react-uploader` `lib-react` に依存し Svelte に依存しない。3 版とも共通で `@svar-ui/filemanager-store`(依存は `lib-state` だけ)、`@svar-ui/filemanager-data-provider`、`@svar-ui/filemanager-locales`、`lib-dom`、`lib-state` に依存する。つまり**フレームワーク非依存の store / data-provider / locales を核にし、描画層を 3 回書いている**。React 版は 2025-11、Vue 版は 2026-05 に npm へ初出(Svelte 版が先)。
3. **Web Components 1 本 + 生成したラッパー**: Uploadcare(「アダプタ不要」。React 用だけ薄い `@uploadcare/react-uploader`)、FilePond v5(v4 のフレームワーク別アダプタをやめ、カスタム要素を各フレームワークから直接使う方針へ)、Google の `<drive-picker>`(React 版は WC のラッパー)、Orama(Stencil の出力ターゲット)。

Kendo UI は 4 フレームワーク向けに「natively」作ったと説明するが、FileManager は jQuery 系(と Blazor・ASP.NET)にしか無い。

**バックエンドとの繋ぎ方は 5 通り観測された**
1. **固定のプロトコル + 既製サーバ/コネクタ**: elFinder(Client-Server API 2.1 + PHP コネクタ)、Syncfusion(`ajaxSettings` + プロバイダ別の既製サービス)、Kendo(`transport` の 4 URL)、Webix(Go / Node のバックエンド同梱)、CKFinder(PHP / .NET / Java コネクタ)、Vuefinder(OpenAPI 3.0 で契約を公開 + PHP 実装)。
2. **クライアント側のプロバイダ/ドライバを差し替える口**: DevExtreme の Custom provider(操作ごとの関数)、Vuefinder の `driver`、Webix の `Backend` サービスの継承、SVAR の `RestDataProvider`(イベントバスへ `api.setNext(provider)` で挿す。外せば自前)。
3. **データとコールバックだけ受け、I/O は呼び出し側**: Cubone(`files` + `onRename` 等)、Chonky(表示層に徹する)、SVAR(`data` + `onRenameFile` 等)。
4. **提供元の SaaS + ブラウザへ渡す短命トークン**: Box(Token Exchange)、CKBox(`tokenUrl`)、Filestack(policy + signature)、Cloudinary(署名)、Uploadcare(公開鍵)。
5. **提供元がホストする iframe / ポップアップ + postMessage**: OneDrive Picker v8、Google Picker、Dropbox、Box Embed。

**保守が止まった・止まりかけの OSS が多い**: Chonky(npm 最終 2022-01)、Filebrowser 本家(2026-09 archived)、Microsoft Graph Toolkit(2026-08 退役)、`react-filepond` 等の v4 アダプタ(v5 非対応)。elFinder は 2.1.70(2026-08)が出ているが README が旧版の危険を警告している。

**「ゴミ箱と復元」「版の履歴」を部品として持つ OSS は、今回の範囲では確認できなかった**(Box はサービス側の機能。OSS の各 README の機能一覧に trash / version history は見当たらない。網羅的には調べていない)。

### 3.2 検索 UI

**Pagefind は同じ検索エンジンに対し 4 つの配り方を並べている**(https://pagefind.app/docs/ 各ページ、https://pagefind.app/llms-component-ui.txt)
- ヘッドレスの JS API(`await import("/pagefind/pagefind.js")` → `search()`。結果は `data()` で遅延読み込み)。
- Default UI(`new PagefindUI({element})`。CSS を読まなければ素の HTML として自前で装飾可)。
- Modular UI。
- **Component UI**(v1.5.0、2026-04-06)。Web Components で、完成品(`<pagefind-modal>` + `<pagefind-modal-trigger>`、`<pagefind-searchbox>`)と部品(`<pagefind-input>` `<pagefind-results>` `<pagefind-summary>` `<pagefind-filter-pane>` `<pagefind-filter-dropdown>` `<pagefind-keyboard-hints>` `<pagefind-config>`)の 2 段。部品は `instance` 属性で状態を共有し、自作のカスタム要素も `registerInput/Results` で参加させられる。
- 公式の LLM 向け参照は「Component UI が Default UI を置き換える。Default UI は legacy」と書き、v1.5.0 のリリースノートは「Default UI と Modular UI は当面サポート継続」と書く。削除時期の告知は見つからなかった。
- スタイルの方針: ホスト要素に `all: initial` を当て、サイトの CSS を継承させない。**テーマを変える経路は CSS 変数 `--pf-*` だけ**と明記。結果の中身は `<script type="text/pagefind-template">` のテンプレート(または `resultTemplate` 関数)で差し替え、その中は通常のカスケードが効く。Shadow DOM を使っているかどうかは未確認。

**「検索結果から原文の該当箇所へ」に当たる Pagefind の仕組み**(https://pagefind.app/docs/sub-results/ , https://pagefind.app/docs/highlighting/)
- サブ結果: `id` を持つ見出し(h1〜h6)で結果を分割し、各サブ結果がその見出しのアンカー付き URL を持つ。1.6.0 から `id` + `data-pagefind-title` を持つ任意の要素も対象。
- ハイライトは 2 段階で、**遷移先のページ側にも導入が要る**。検索側で `highlightParam` を設定すると結果の URL に検索語がクエリで付く。遷移先で `pagefind-highlight.js` を import し `new PagefindHighlight({highlightParam})` を呼ぶと、Mark.js 相当で該当語を囲む。

**検索バックエンドの差し替え口が事実上の標準になっている**: InstantSearch の `searchClient` を、Meilisearch(instant-meilisearch)・Typesense(adapter)・Searchkit(Elasticsearch)が実装している。DocSearch も `transformSearchClient` を持ち、Typesense と Meilisearch(tauri-apps 製)がそれぞれ DocSearch 互換の UI を別パッケージで配っている。Elastic Search UI は自前のコネクタ契約(4 メソッド)を持つ。

**ブラウザへ置く鍵の扱い**: Algolia は検索専用 API キー、Typesense は Search 権限だけのキー、Meilisearch は Search key または Tenant token(バックエンドで生成する短命トークンにフィルタを埋め込む)。Elastic の Serverless は CORS のためブラウザ直結できず、プロキシ(`ApiProxyConnector`)を使う。

### 3.3 文書ビューア

**PDF.js の 3 通り**(https://mozilla.github.io/pdf.js/getting_started/ , https://raw.githubusercontent.com/wiki/mozilla/pdf.js/Frequently-Asked-Questions.md , https://raw.githubusercontent.com/wiki/mozilla/pdf.js/Third-party-viewer-usage.md)
- 層: Core(worker。直接利用は "advanced")/ Display(`pdfjsLib.getDocument`。版番号の基準になる API)/ Viewer(Firefox 内蔵ビューアの UI)。
- viewer.html を iframe で埋めることはできるが、公式は「自サイトへ埋めるなら、無改変のままにしないでほしい。re-skin するか土台にして作ること」と書いている。
- viewer.html は別オリジンのファイルを既定で拒否する(`web/app.js` の `validateFileURL`。GENERIC ビルドのみ。理由は content spoofing の防止)。同一オリジンに置くか、CORS + 改変、またはサーバ側プロキシが要る。
- ライブラリ利用では `GlobalWorkerOptions.workerSrc` が必須で、API と worker は完全に同じ版でなければならない。
- 部品利用は `EventBus` → `PDFLinkService` → `PDFFindController` → `PDFViewer` の順に組む(`examples/components/simpleviewer.mjs`)。
- ページ内のレイヤ(`web/pdf_page_view.js`): `canvasWrapper` `textLayer` `annotationLayer` `annotationEditorLayer` `xfaLayer` `structTreeLayer` `drawLayer`。

**該当箇所へ飛ばす URL フラグメント**
- wiki の "Viewer options" に載るもの: `#page=2`、`#zoom=200`(`page-width` `page-fit` `auto`、`[zoom],[left],[top]`)、`#nameddest=`、`#pagemode=`(`none` / `thumbs` / `bookmarks` / `attachments`)。`&` で連結。https://raw.githubusercontent.com/wiki/mozilla/pdf.js/Viewer-options.md
- **`#search=` と `#phrase=true` は wiki には無いが実装にある**。`web/pdf_link_service.js` の `setHash` が `search` を読み(`"` を除去、`phrase=true` なら句、そうでなければ空白区切りの語の配列)、`findfromurlhash` を発火、`app.js` がそれを `find` イベント(`highlightAll: true`、大文字小文字を区別しない)へ変換する。https://raw.githubusercontent.com/mozilla/pdf.js/master/web/pdf_link_service.js — **文書化されていない挙動なので、版によって変わりうる**。
- プログラムからは `eventBus.dispatch("find", { type: "", query })`。iframe の親からは `webviewerloaded` イベント(viewer が `parent.document` へも dispatch)と `PDFViewerApplication.initializedPromise` を待って操作する。
- Chromium 内蔵の PDF ビューアは、ソース(`open_pdf_params_parser.ts`、main ブランチ)上は `page` `zoom` `view` `nameddest` `toolbar` `navpanes` `search`(+`phrase`)とテキストフラグメントを読む。安定版での挙動は未確認。https://raw.githubusercontent.com/chromium/chromium/main/chrome/browser/resources/pdf/open_pdf_params_parser.ts

**HTML / テキストの原文へ飛ばす標準の仕組み: Text Fragments(`#:~:text=`)**
- 対応: Chrome 81+、Edge 83+、Safari 16.1+、Firefox 131+(caniuse は Firefox に未解決の問題ありと注記)。https://caniuse.com/url-scroll-to-text-fragment
- 仕様は「トップレベルの遷移に限る(iframe 不可)」と書きつつ、「厳密には正しくない。Chrome は same-origin の起点なら許す」と注記している。**iframe 内で効くかはブラウザ別の実測が要る**。https://wicg.github.io/scroll-to-text-fragment/
- fragment directive は読み込み時に URL から除かれ、ページのスクリプトから直接は読めない。https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Fragment/Text_fragments

**商用ビューア 2 社は iframe から離れた**: Nutrient は 2024.2 で iframe から Shadow DOM へ、Apryse は v11(2024-10)で Web Component を既定にした(iframe は選択肢として残る)。Apryse は v12 で旧来の命令的なヘッダ API(`setHeaderItems`)を削除し、JSON で UI を宣言する Modular UI に一本化した。Nutrient は「CSS を `styleSheets` で注入」「ツールバー項目の配列を関数で変換」「`ui` のスロット差し替え」の 3 段。

**オフィス文書は iframe + サーバ間プロトコル**: ONLYOFFICE(`api.js` が iframe を作る。文書はサーバが `document.url` を取りに来て、`callbackUrl` へ保存を通知。JWT)、Collabora(WOPI。ホスト側が WOPI エンドポイントを実装)。

### 3.4 LLM / チャット系

- 「script タグ 1 行」には 3 つの型がある。(a) script の `data-*` 属性で設定(AnythingLLM、Kapa、Dropbox)、(b) グローバルの設定オブジェクトを先に置く(Dify の `window.difyChatbotConfig`、Chatwoot の `window.chatwootSettings`、Intercom)、(c) ESM を import して `init()` を呼ぶ(Flowise、Inkeep、Typebot)。
- 描画先は 3 通り。自前のサーバのページを iframe で開く(Dify、Chatwoot)/ カスタム要素(Flowise、Typebot)/ Shadow DOM(Inkeep)。
- iframe 型は見た目の変更の口が狭い(Dify はバブルのボタンの CSS 変数だけ)。Shadow DOM 型の Inkeep は「Shadow DOM の中へ CSS を注入する」設定(`styles: [{type:'style'|'link'}]`)を別に用意している。
- 許可オリジン: AnythingLLM は embed ごとの許可リストをサーバで `Origin` と照合(リストが無いと全許可)。
- Open WebUI に公式の埋め込み手段は見つからなかった。根拠は公式リポジトリの利用者の投稿(「no official, first-class way」)で、メンテナの見解は未確認。

---

## 4. 方式ごとの集計

1 製品が複数の方式を採る場合は、それぞれに数えた。対象は 1 節の表の製品(類例を含む)。数は「公式に確認できたもの」だけで、未確認は入れていない。

### 4.1 配布の形

| 方式 | 数 | 製品 |
| --- | --- | --- |
| **script / CDN で読み、命令的な API でコンテナへ描く**(`new X().show()` / `X.mount(el, opts)` / `$(el).plugin()`) | 22 | Box UI Elements(CDN)、Box Preview、elFinder、Syncfusion(JS)、DevExtreme(jQuery)、Kendo(jQuery)、Webix、CKBox、CKFinder、Filestack、Uppy(Dashboard)、Cloudinary、Pagefind Default UI、DocSearch、meilisearch-docsearch、typesense-docsearch.js、instantsearch.js、Mendable、Inkeep、Nutrient、Apryse、PDF.js(viewer 部品) |
| うち jQuery に依存 | 3 | elFinder、Kendo、DevExtreme(jQuery 版) |
| **React コンポーネント**(npm) | 20 | Box UI Elements、SVAR、Cubone、Chonky、CKBox、filestack-react、@uppy/react、@uploadcare/react-uploader、drive-picker-react、Syncfusion / DevExtreme の React 版、DocSearch、react-instantsearch、Elastic Search UI、@orama/ui、Inkeep、Mendable、Kapa SDK、react-pdf、EmbedPDF、ONLYOFFICE、flowise-embed-react(@react-pdf-viewer は archived のため除外) |
| **Web Components(カスタム要素)** | 11 | Uploadcare、FilePond v5、Google `<drive-picker>`、Pagefind Component UI、Orama wc-components、Coveo Atomic、EmbedPDF `<embedpdf-viewer>`、Apryse(v11 以降の既定)、Flowise、Typebot、MGT(退役) |
| うち Stencil 製 | 2 | Orama、Coveo Atomic(現行は lit も依存に持つ) |
| Shadow DOM へ描くがカスタム要素としては配らない | 2 | Nutrient、Inkeep |
| **提供元(または自サーバ)のページを iframe で開く** | 12 | Box Embed、OneDrive Picker v8、Google Picker(WC の中身)、Dropbox Embedder、ONLYOFFICE、Collabora、PDF.js viewer.html、Google Docs Viewer、Office ビューア、Dify、Chatwoot、Apryse(選択肢) |
| ポップアップ窓 | 2 | Dropbox Chooser / Saver、OneDrive Picker v8(選択肢) |
| **script 1 行 + `data-*` 属性**で設定 | 3 | AnythingLLM、Kapa、Dropbox |
| script + グローバル設定オブジェクト | 4 | Dify、Chatwoot、Intercom、Botpress |
| **ヘッドレス層を別に配る**(UI なしの状態・ロジック) | 9 | Uppy(フック / ヘッドレス部品)、Pagefind(JS API)、Elastic Search UI(コア)、InstantSearch(コネクタ)、Coveo Headless、EmbedPDF(core + プラグイン)、Kapa React SDK、PDF.js(`pdfjs-dist`)、DocSearch(`@docsearch/core`) |
| Vue コンポーネント(ネイティブ) | 3 | Vuefinder、SVAR Vue、vue-instantsearch |
| Svelte コンポーネント(ネイティブ) | 1 | SVAR Svelte |
| **単体アプリのみ(組み込み部品なし)** | 4 | Filebrowser、Open WebUI、Nextcloud(部品は Nextcloud アプリ向け)、Meilisearch の mini-dashboard |

### 4.2 複数フレームワークへの対応のしかた

| 方式 | 数 | 製品 |
| --- | --- | --- |
| 素の JS(または jQuery)実装 + フレームワーク別の薄いラッパー | 6 | Syncfusion、DevExtreme、Filestack、ONLYOFFICE、Uppy(Dashboard の各版)、Flowise |
| Web Components 1 本(+ 必要なら生成/薄いラッパー) | 7 | Uploadcare、FilePond v5、Google drive-picker、Orama、Coveo Atomic、EmbedPDF(完成ビューア)、Pagefind Component UI |
| フレームワークごとに別実装し、状態・通信の層を共有 | 3 | SVAR、InstantSearch 系、EmbedPDF(ヘッドレス) |
| React だけ + 非 React 向けに React を同梱した CDN ビルド | 3 | Box UI Elements、CKBox、DocSearch(vanilla 版は Preact への alias) |
| 単一フレームワークのみ | 6 | Cubone、Chonky、react-pdf、Elastic Search UI(React)、Vuefinder(Vue)、Kendo FileManager(jQuery) |

### 4.3 カスタマイズの口

| 口 | 数 | 製品 |
| --- | --- | --- |
| **CSS カスタムプロパティ(CSS 変数)** | 13 | CKBox、Uploadcare、FilePond v5、Pagefind(`--pf-*` / `--pagefind-ui-*`)、DocSearch、Inkeep、Dify、Collabora、MGT、Box(design tokens。CSS 変数として実装されているかは未確認のため数に入れず)、Syncfusion / Kendo(ThemeBuilder の出力)、meilisearch-docsearch、Coveo Atomic |
| オプション / 属性のフラグ(表示・非表示、色、ロゴ) | ほぼ全部 | — |
| **項目の配列でツールバー / メニューを構成** | 6 | Syncfusion、DevExtreme、Kendo、Nutrient(関数で配列を変換)、Box(`itemActions`。追加のみ)、Chonky(FileActions) |
| UI を JSON / 設定オブジェクトで宣言 | 2 | Apryse(Modular UI)、EmbedPDF(`config.layout` `commands`) |
| **レンダー関数 / コンポーネントの差し替え** | 8 | DocSearch(`hitComponent` 等)、Elastic Search UI(`view`)、Orama(`resultItemRender`)、Pagefind(`resultTemplate`)、Cubone(`filePreviewComponent`)、Nutrient(`ui` スロット)、SVAR、Webix(クラスの継承 + `override`) |
| HTML テンプレート(`<template>` / `<script type=…>`) | 3 | Pagefind Component UI、MGT、Kendo(プレビュー枠) |
| Shadow DOM / iframe の内側へ CSS を注入する専用の設定 | 3 | Nutrient(`styleSheets`)、Inkeep(`theme.styles`)、Flowise(`customCSS`) |
| ヘッドレス層へ降りて UI を自作 | 9 | 4.1 の「ヘッドレス層」と同じ |
| i18n: 文言オブジェクトの上書き | 多数 | Box(`messages`)、DocSearch(`translations`)、Uploadcare、Uppy、Filestack(`customText`)、Cloudinary(`text`)、Orama(`dictionary`)、Pagefind ほか |
| i18n: ロケール別のビルドを配る | 1 | Box(CDN 版) |

### 4.4 バックエンドとの接続

| 方式 | 数 | 製品 |
| --- | --- | --- |
| 提供元の SaaS へ直接 + ブラウザ用の鍵 / 短命トークン | 13 | Box、CKBox、Filestack、Uploadcare、Cloudinary、Algolia、Inkeep、Kapa、Mendable、Orama Cloud、Coveo、Google、Dropbox |
| **固定の HTTP 契約 + 参照サーバ / コネクタを同梱** | 8 | elFinder、Syncfusion、Kendo、Webix、CKFinder、Vuefinder(OpenAPI)、Uppy(Companion / Tus)、FilePond |
| **クライアント側のアダプタ / プロバイダ / ドライバを差し替える口** | 9 | DevExtreme(Custom provider)、Vuefinder(`driver`)、Webix(`Backend` の継承)、SVAR(`RestDataProvider`)、Elastic Search UI(コネクタ)、InstantSearch(`searchClient`)、DocSearch(`transformSearchClient`)、FilePond(`createStoreExtension`)、Uppy(アップローダのプラグイン) |
| データとコールバックだけ受ける(I/O は呼び出し側) | 4 | Cubone、Chonky、SVAR、Kapa SDK |
| 通信へ interceptor を差し込む | 1 | Box(`requestInterceptor` / `responseInterceptor`) |
| iframe + postMessage でトークンや命令をやりとり | 5 | OneDrive Picker v8、ONLYOFFICE、Collabora、Dify、Chatwoot |
| サーバ間プロトコル(WOPI / コールバック URL) | 2 | Collabora、ONLYOFFICE |
| 許可オリジンの登録(CORS / ドメイン)を要求 | 4 | Box、Dropbox、AnythingLLM、Collabora(`PostMessageOrigin`) |
| バックエンド無し(静的ファイル) | 1 | Pagefind |

---

## 5. 実測で確かめるべき点

事実の収集の範囲では決まらず、手元で動かさないと分からないこと。

1. **PDF.js の `#search=` / `#phrase=true`**: wiki に載っていない挙動。現行の `pdfjs-dist` 6.5.x の viewer.html で、(a) iframe の `src` に付けて効くか、(b) 読み込み後に `location.hash` を変えて効くか、(c) 日本語の語で一致するか(`matchDiacritics: true` 固定、空白区切りで語に分割)、(d) 該当ページまでスクロールするか。
2. **PDF.js viewer.html を別オリジンの API から配る PDF に使えるか**: 既定では拒否される。組み込み先のオリジン、viewer.html のオリジン、REST API のオリジンの 3 者の関係ごとに、何を同一オリジンに置く必要があるか。
3. **ブラウザ内蔵の PDF ビューアでの `#page=` `#search=`**: Chrome / Edge / Firefox / Safari の安定版で、`<iframe src="…pdf#page=3&search=…">` が効くか(Chromium はソース上は `search` を読む)。
4. **Text Fragments(`#:~:text=`)が iframe 内の文書で効くか**: Chrome(same-origin なら可との注記)、Firefox 131+、Safari 16.1+ のそれぞれ。日本語の語でも一致するか。
5. **Box の CDN 版 `*.no.react.js` が要求する React の版**: 公式ページは「16.6 以上 18 未満」、npm 版は 18 / 19。現行の CDN ビルド(26.x 〜 28.x)で実際にどうか。「React を同梱した別ビルドを配る」方式の実態(バンドルのサイズ、ページに別の版の React があるときの共存)の参考になる。
6. **Box の npm 版を、webpack 以外(Vite 等)のバンドラで入れられるか**: 約 70 個の peer 依存、SCSS、コード分割。React 製の部品をそのまま npm で配ったときに利用側へ出る負担の実例として。
7. **Pagefind Component UI のスタイルの隔離の実装**: Shadow DOM か、light DOM + `all: initial` か。組み込み先のグローバル CSS(Tailwind の preflight、リセット CSS)から受ける影響。
8. **Web Components を各フレームワークから使ったときの具合**: React 19(プロパティ・イベントの受け渡し)、Vue(`isCustomElement`)、Angular(`CUSTOM_ELEMENTS_SCHEMA`)、Svelte で、Uploadcare / FilePond v5 / `<drive-picker>` のどれか 1 つを実際に入れて、型・イベント・SSR の扱いを見る。
9. **Shadow DOM へ描く部品に、外からテーマを当てる手間**: Nutrient の `styleSheets`、Inkeep の `theme.styles` のように「CSS を注入する設定」を別に要するかどうか。CSS 変数だけで足りる範囲。
10. **SVAR の「フレームワーク別に別実装 + 共有 store」方式の規模**: `@svar-ui/filemanager-store` と各フレームワーク版のソースの行数の比。1 人で保守する場合の量の見積もりの材料として。
11. **iframe 型で、ホストのページとの間の高さの追従・フォーカス・キーボード操作・クリップボード**: Box Embed は `allow` 属性を要求している。OneDrive Picker v8 の postMessage のハンドシェイクの実装量。
12. **ブラウザへ渡すトークンの失効と更新**: Box は「表示中は失効しないと仮定」(Explorer)と「トークンを返す関数」(React 版、Preview)の両方がある。関数型で渡したとき、失効後の再取得が実際に走るか。

---

## 6. 確かめられなかったこと

### Box
- Content Picker / Uploader / Sidebar / Open With の各ページのオプションとイベント(Explorer と Preview だけ取得した)。CDN 版のグローバル名(`Box.ContentPicker` 等)。
- `theme`(design tokens)を `show()` のオプションと React の props のどちらでどう渡すかの具体例。トークンが CSS 変数として実装されているか。
- Sass 変数の上書きによるテーマの手順の有無。
- Preview へ利用者が独自のビューアを登録する API の有無(取得した README には、既存ビューアの有効/無効と設定しか無かった)。
- `*.no.react.js` が要求する React の版(公式ページと npm 版で食い違う)。
- Box Embed とホストのページの間の postMessage API の有無。
- npm の `box-content-preview` の `created` が 2026-06-02 と返った理由(パッケージの再作成か、registry の表示か)。

### ファイルマネージャ・ピッカー
- SVAR: テーマとツールバー/メニューのカスタマイズ API の詳細。
- Vuefinder: テーマ・ロケール・機能フラグの API の詳細(README しか取得していない)。
- elFinder: クライアント側のツールバー/コンテキストメニュー構成オプションの一次情報。
- Syncfusion / DevExtreme: 各フレームワーク版が「ラッパーである」という公式の説明文(npm の依存関係からの確認のみ)。Syncfusion の CSS 変数によるテーマ。DevExtreme の非商用ライセンスの現行条件。
- Kendo: Blazor 版が native 実装かどうか。Vue 版に FileManager が無いことの明示の記述。
- CKFinder: 現行の版と保守状況、配布の形の詳細(ドキュメントの著作権表示は 2003-2019)。
- Filestack: CSS クラス一覧のページ本文。
- Uploadcare: 旧 jQuery ウィジェットからの移行手引きの本文、署名付きアップロードの設定名、Vue / Angular / Svelte 専用の npm ラッパーの有無。
- Uppy: Svelte のドキュメントの本文、Companion の CORS 設定の詳細。
- Cloudinary: ウィジェットが iframe で描かれるという公式の記述、Upload Widget の script の URL。
- Dropbox: Chooser / Saver の外観を変える API の有無。
- Google: `<drive-picker>` の属性の全一覧。
- OneDrive: v8 用の SDK が npm に公開されているか。
- Nextcloud: `@nextcloud/dialogs` の FilePicker が Nextcloud の外で動かないという明示の記述、外部オリジンからの WebDAV の CORS の扱い。外部ドメインからの iframe 埋め込みでログインが通らないという報告は二次情報。
- Filebrowser: FileBrowser Quantum に外部サイト埋め込み用の部品があるか。
- FilePond: v5 のテーマ機構の全体、v4 からの移行ページ。
- Chonky: 作者によるメンテ停止の明示の宣言(見つからなかった)。
- OSS のファイルマネージャ部品のうち「ゴミ箱と復元」「版の履歴」を持つものの有無(網羅的には調べていない)。

### 検索 UI
- Pagefind Component UI が Shadow DOM か light DOM か。Default UI / Modular UI の削除予定時期。
- meilisearch-docsearch の React / Vue ラッパーの有無(README に無いことだけ確認)。
- Typesense の scoped search key の仕様、`typesense-docsearch.js` の `next`(5.x)の内容。
- DocSearch v4 の正確なリリース時期と v3 からの全変更点。
- InstantSearch の層構成(別担当)。
- Orama: `orama-ui-components` が公式に非推奨かどうか、`@orama/ui` が後継と宣言されているか。
- Elastic Search UI: `view` 差し替えの詳細、公式の保守方針。
- Kapa: ウィジェットが Shadow DOM か、`data-*` の全一覧。Mendable の現在の保守状況。
- Coveo Atomic: Stencil から Lit への移行の公式説明。Sajari / Search.io は調べていない。

### 文書ビューア
- PDF.js wiki の `Setup-PDF.js-in-a-website`(取得できなかった)。
- Firefox / Chrome の内蔵ビューアで `#search=` 等が実際に効くか(Chromium はソースのみ)。
- Nutrient: iframe フォールバックを有効にするオプション名、テーマ API の詳細。
- Apryse: Web Component が Shadow DOM を使うか、i18n の API。
- EmbedPDF: 完成ビューアが Shadow DOM か、Preact 対応の有無。
- ONLYOFFICE: Community 版の同時接続の上限の現行値。Collabora: ライセンスと版。
- Google Docs Viewer の公式ドキュメントの現存(見つからなかっただけで、無いとは断定できない)。Office の `embed.aspx` の公式仕様ページ。
- Text Fragments が iframe 内で効くかの、ブラウザ別の実挙動。

### チャット系
- AnythingLLM: ウィジェットのスタイルの隔離の方式、`data-*` 以外の CSS 上書き手段、ライセンス。
- Open WebUI: 公式ドキュメント側に埋め込みの記載が無いことの網羅的な確認。メンテナの公式見解。
- Chatwoot: 公式ドキュメント(取得できず、ソースだけで確認)。Dify・Chatwoot のライセンス。
- Intercom が iframe で描くか。

### 共通
- GitHub API がレート制限に達したため、一部のリポジトリの archived フラグと最終 push 日は未確認(保守状況は npm の公開日で代用した)。
- 各製品のアクセシビリティ(キーボード操作、スクリーンリーダー)の対応は調べていない。
