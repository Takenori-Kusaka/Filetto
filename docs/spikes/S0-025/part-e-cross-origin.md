# Part E: 別オリジンのサーバー(http://localhost:8787 など)への接続の制約

確認日はすべて 2026-12-26。

## E.1 3 つの独立した関門

利用者のページ(オリジン A)から Filetto のサーバー(オリジン B = `http://localhost:8787` など)へ `fetch` する場合、互いに独立した関門が 3 つある。

| 関門 | 何を見るか | 通す条件 |
| --- | --- | --- |
| (1) Mixed Content | https のページから http の資源を取るか | 宛先が「potentially trustworthy」(https、または loopback)であること。loopback を例外にするかはエンジンで違う |
| (2) Local Network Access(LNA) | 要求が「より私的なアドレス空間」へ向かうか(public → local / loopback、local → loopback) | 利用者(ブラウザを使う人)が権限プロンプトで許可する。ページが secure context であること |
| (3) CORS | 別オリジンの応答をスクリプトが読めるか | サーバーが `Access-Control-Allow-Origin` 等を返す |

加えて、Cookie で認証する場合は (4) SameSite / 第三者 Cookie の関門がある。

## E.2 Local Network Access(旧 Private Network Access)の 2026-12 時点の状況

### 仕様
- WICG「Local Network Access」。Draft Community Group Report、2026-08-07 付け。W3C 勧告ではない。 https://wicg.github.io/local-network-access/
- 定義: 要求先の IP のアドレス空間が、要求元の文書のアドレス空間より「less public」であるものが local network request。loopback は local / public より less public、local は public より less public。**loopback 発の要求は対象外**(原文: "Requests originating from the loopback address should not be considered local network requests, and should not be subject to local network access checks")。
- 権限は 2 つ: `local-network`(local 宛て)と `loopback-network`(loopback 宛て)。旧名 `local-network-access` は別名として残る。
- secure context 限定。非 secure context からの local network request はネットワークエラー。
- Private Network Access(プリフライトで機器側がオプトインする方式)は保留となり、LNA(権限プロンプト方式)が置き換えた。Chrome の公式ブログ原文: "Local Network Access replaces that effort, after PNA was put on hold." https://developer.chrome.com/blog/local-network-access (公開 2025-06-09、更新 2025-09-29)
- Chrome の開発者向け指針: PNA のヘッダは新規コードで扱わない("do not add PNA handling to new code"、"PNA preflights were never enforced as a blocking requirement and are not needed as a fallback")。通常の CORS ヘッダは引き続き必要。 https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access.md.txt

### Chrome / Edge(Chromium)
- Chrome 138 でフラグによる試用、**Chrome 142 で権限プロンプトを既定で有効化**(公式ブログの更新注記 "The Local Network Access permission prompt is launching in Chrome 142")。 https://developer.chrome.com/blog/local-network-access
- 対象(142 時点): `fetch()`、サブリソースの読み込み、サブフレームのナビゲーション。当初は WebSocket / WebTransport / WebRTC が対象外(公式ブログ)。
- 二次情報(公式のリリースノートで未確認): Chrome 145 で権限を `local-network` と `loopback-network` に分割、Chrome 147 で WebSocket / WebTransport へ拡大、Chrome 156(2026-10-20 安定版)で企業向けの一時的な無効化ポリシー `LocalNetworkAccessRestrictionsTemporaryOptOut` を削除。 https://dev.to/instatunnel/chromes-local-network-access-prompt-what-breaks-for-localhost-dev-and-when-a-tunnel-is-the-wrong-4375 ほか複数の二次記事が一致。MDN の記述(権限の 2 分割、WebSocket/WebTransport/WebRTC が対象)とは整合する。
- iframe への委譲: 既定の許可リストは `self`。別オリジンの iframe には `allow="local-network; loopback-network"`、または `Permissions-Policy: loopback-network=(self "https://...")`。許可の判断は埋め込み元(トップレベル)のオリジンに結び付く。 https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Local_network_access
- Mixed Content との関係: Chromium は `http://localhost` / `http://127.0.0.1` を potentially trustworthy と扱うので、https のページからの要求は mixed content にならず、LNA の `loopback-network` のプロンプトだけが関門になる(仕様の記述: "we do not need special handling for the loopback case as it is already considered to be potentially trustworthy")。プライベート IP リテラル(`http://192.168.x.x`)、`.local`、`targetAddressSpace` を付けた `fetch` は、**権限が許可された場合に限り** mixed content の遮断が緩む。
- Service Worker / Shared Worker は最初のプロンプトを出せない(事前にそのオリジンへ許可が要る)。
- Edge は 143 から同じ制限(二次情報)。 https://www.posprintfix.com/browsers.html

### Firefox
- **Firefox 153(2026-07-21)で既定で有効**。リリースノート原文: "Local Network Access restrictions are now enabled by default for all users." https://www.firefox.com/en-US/firefox/153.0/releasenotes/
- 対象の API(MDN): サブリソース、`fetch()`、サブフレームのナビゲーション、Service Worker、WebSocket、WebTransport、WebRTC。
- 企業向けポリシー `LocalNetworkAccess`(`Enabled` / `EnablePrompting` / `SkipDomains` / `Locked`)。`SkipDomains` は要求元と要求先の両方に対して照合する。 https://mozilla.github.io/enterprise-admin-reference/reference/policies/localnetworkaccess
- デスクトップ限定か Android を含むかは、リリースノートからは確かめられなかった(二次情報は「デスクトップのみ」とする)。
- Firefox も以前から `http://localhost` を mixed content の例外にしている(Firefox 55 以降。WebKit のバグ 173161 の報告者の記述)。

### Safari(WebKit)
- **https のページから `http://localhost` / `http://127.0.0.1` への `fetch` は、mixed content として遮断される状態が続いている**。WebKit Bug 171934「Don't treat loopback addresses (127.0.0.0/8, ::1/128, localhost, .localhost) as mixed content」は 2026-12-26 時点で Status = NEW(未解決)。最新のコメントは 2026-08-19 で、"As far as I understand, WebKit has not shipped a similar defense." とある。 https://bugs.webkit.org/show_bug.cgi?id=171934
- LNA の実装は進行中。メタバグ 250607「Implement Local Network Access」は NEW。機能フラグの作成(295048)・WPT の取り込み・Fetch の拡張・検査アルゴリズム(319907、2026-09-11 コミット。「ネイティブの権限プロンプトはまだ無く、Prompt の判断は Denied として扱う」)は FIXED、**既定で有効にする(295047)は NEW**。171934 はこのメタバグに依存する。出荷の版の記述は無い。 https://bugs.webkit.org/show_bug.cgi?id=250607 / https://www2.webkit.org/show_bug.cgi?id=319907
- WebKit の standards position(Issue #520)は Open、立場の付与なし、ラベル `concerns: venue`。 https://github.com/WebKit/standards-positions/issues/520
- 学部論文の実測(二次情報、2026): Safari では https のページから localhost の画像(受動的な資源)は読めたが、script / iframe / `fetch()` は mixed content として遮断。 https://www.cs.ru.nl/bachelors-theses/2026/Aditya_Desai___1114348___Evaluating_the_Effect_of_Local_Network_Access_on_DNS_Rebinding_Attacks.pdf
- `*.localhost` の名前解決: WebKit はシステムのリゾルバへ問い合わせる(Bug 160504)。macOS 26 で OS 側が補ったという記述は二次情報のみ。

### まとめの表(利用者のページ → `http://localhost:8787` への `fetch`)

| 利用者のページのオリジン | Chrome / Edge(142+ / 143+) | Firefox(153+) | Safari |
| --- | --- | --- | --- |
| `http://localhost:5173`(開発中。loopback 発) | 制限なし(LNA の対象外。CORS のみ) | 制限なし(同左。仕様どおりなら) | mixed content ではない(http → http)。CORS のみ |
| `https://app.example.com`(公開アドレスの https) | `loopback-network` の権限プロンプト。許可で通る。CORS は別に必要 | 権限プロンプト(「このデバイス上のアプリやサービスへのアクセス」)。許可で通る | **mixed content として遮断**(回避する設定なし) |
| `http://intranet.example`(非 secure context) | secure context でないため LNA の要求は失敗(仕様)。loopback 宛てが該当するかは実測が要る | 同左(実測が要る) | http → http なので mixed content ではない。LNA は未出荷 |
| `https://portal.corp.local`(社内 = local アドレス空間の https) | 仕様は local → loopback を権限の対象とする。Chrome の公式ブログは最初の段階を public → local/loopback とし、local → loopback は将来とした。現状は実測が要る | MDN は「local website が loopback へ要求するとプロンプト」と書く | mixed content として遮断 |
| 別オリジンの iframe の中(Filetto の UI を iframe で埋める場合) | iframe の src が `http://localhost:8787` なら、サブフレームのナビゲーション自体が LNA の対象。https の親に http の iframe は mixed content(loopback は例外扱いか実測が要る) | 同左 | http の iframe は遮断 |

Filetto のサーバーを `http://192.168.x.x:8787` や `http://nas.local:8787`(LAN の別ホスト)で動かす場合は、loopback の例外が無いので、https のページからは **どのブラウザでも mixed content**。Chromium / Firefox では LNA の権限が許可された場合に限り緩む(IP リテラル・`.local`・`targetAddressSpace: "local"`)。Safari では通らない。サーバーを https(公開 CA の証明書。例: Tailscale / Caddy / 逆プロキシ)にすれば mixed content は消えるが、LNA の `local-network` のプロンプトは残る。

## E.3 CORS

- 別オリジンである以上、Filetto のサーバーが `Access-Control-Allow-Origin` を返す必要がある(Hono の `cors` ミドルウェア相当)。`Content-Type: application/json` の POST、`Authorization` ヘッダ、PUT / DELETE / PATCH はプリフライト(OPTIONS)になる。 https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS
- 資格情報つき(`credentials: "include"`)では、`Access-Control-Allow-Origin` / `-Headers` / `-Methods` / `-Expose-Headers` にワイルドカード `*` を使えず、`Access-Control-Allow-Credentials: true` が要る(同上)。
- ローカルのサーバーが `Access-Control-Allow-Origin: *` を返すと、**任意の Web サイトが(LNA のプロンプトが無い / 許可済みのブラウザで)文書倉庫を読める**。LNA の仕様自身が「CORS は保護ではなかった」前提で作られている。許可オリジンの一覧を構成で持つか、トークンを必須にするかは設計の論点(Box UI Elements は「CORS の許可オリジンの登録」+「ダウンスコープしたトークン」を要求する。Part C)。
- LNA の拒否は、コンソールでは CORS のエラーに似た形で現れるという二次情報がある(実測が要る)。

## E.4 Cookie(SameSite・Secure・第三者 Cookie)

- `https://app.example.com` → `http://localhost:8787` は cross-site(かつスキームも違う)。`SameSite=Lax`(既定)の Cookie は `fetch` に付かない。付けるには `SameSite=None; Secure` が要る。
- `Secure` の Cookie を `http://localhost` で設定できるのは Chrome 89+ / Firefox 75+(MDN の Set-Cookie の記述を引いた二次情報)。Safari は長く拒否してきた。Safari 27(2026-09)で `localhost` / `127.0.0.1` の例外が入ったという記述は**二次情報のみ**( https://flaviocopes.com/cookie-not-being-set-in-safari )で、WebKit のリリースノートでは確かめていない。
- Safari(ITP)と Firefox(Total Cookie Protection)は第三者 Cookie を既定で遮断・分割する。Chrome は第三者 Cookie の廃止を撤回した(Part D)。したがって **Cookie による別オリジンの認証はブラウザごとに挙動が割れる**。`Authorization: Bearer` のトークンをページ側の JS から渡す方式は、Cookie の関門を通らない(代わりにプリフライトが必ず飛ぶ。トークンの保管は利用者のアプリの責任になる)。
- iframe で Filetto の UI を埋める場合、iframe の中の Cookie / localStorage は第三者の文脈として分割される(Part D)。

## E.5 別オリジン問題そのものを消す構成(方式の候補として)

- **利用者のアプリのサーバー(または開発サーバー)で逆プロキシする**: `/filetto/*` → `http://localhost:8787`。同一オリジンになるので、mixed content・LNA・CORS・SameSite のすべてが消える。Vite の `server.proxy`、Next.js の `rewrites`、nginx / Caddy。Safari で https のページから使うには、事実上これか、Filetto を https で配るかのどちらか。
- **Filetto を https で配る**(Caddy の内部 CA、mkcert、Tailscale Serve など): mixed content は消える。LNA のプロンプトは残る(宛先が loopback / local のため)。自己署名は証明書エラーで `fetch` が失敗する。
- **利用者のページ自体を loopback から配る**(`http://localhost:xxxx` の社内ツール): LNA の対象外。

## E.6 実測で確かめるべき点(この部分)

1. Chrome(現行の安定版)で、`https://` の公開ページから `http://localhost:8787` へ `fetch` したときのプロンプトの文言、拒否時のエラーの見え方(CORS エラーと区別できるか)、`navigator.permissions.query({name: "loopback-network"})` の返り値。
2. Firefox 153+ で同じ操作。`targetAddressSpace` の要否。プライベートウィンドウでの記憶の有無。
3. Safari(現行の版)で同じ操作が mixed content で落ちること、および `http://127.0.0.1` と `http://localhost` の差。
4. `https` の親ページに `<iframe src="http://localhost:8787/...">` を置いたときの 3 ブラウザの挙動(mixed content の例外が iframe にも効くか、LNA のサブフレームのプロンプト、`allow="loopback-network"`)。
5. 社内ポータル(プライベート IP の https / http)から loopback への要求の扱い(local → loopback)。
6. カスタム要素の中からの `fetch` / `EventSource` / WebSocket が、上と同じ扱いになること(発信元はトップレベルの文書なので同じはずだが、Service Worker 経由にすると最初のプロンプトを出せない)。
7. `Secure; SameSite=None` の Cookie を `http://localhost:8787` が設定し、https の別サイトからの `fetch` に付くか(3 ブラウザ)。Safari の版ごとの差。
8. Vite / Next.js の逆プロキシ経由にしたとき、SSE・大きなファイルのダウンロード・Range 要求が通るか。

## E.7 確かめられなかったこと(この部分)

- Chrome 145 / 147 / 156 の各変更の公式のリリースノート(Chrome Platform Status のページは本文を取得できなかった)。二次記事どうしは一致している。
- 2026-12 時点の Chrome の安定版の版番号。
- Firefox の LNA が Android 版に及ぶか。
- Safari 27 の `Secure` Cookie の loopback 例外(一次情報なし)。Safari の LNA の出荷予定。
- Chromium が local(イントラネット)→ loopback を現在ゲートしているか。
