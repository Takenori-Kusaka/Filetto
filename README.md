# Filetto

<!-- license: code=MIT docs=MIT -->

**人にも AI にも検索可能なファイル倉庫。** 自分の PC に 1 コマンドで立てられ、**ファイルを置いた瞬間から検索できるようになります。**

いま、AI に手元の資料を読ませたい人は、都度ファイルをチャット画面へアップロードするか、RAG 環境を構築してもらうかのどちらかを選んでいます。前者は毎回やり直しで、資料が増えるほど破綻します。後者は依頼できる相手がいなければ成立しません。

Filetto は、**フォルダにファイルを置くという既存の習慣のまま**、そのファイル群を人にも AI にも検索可能な状態にします。人向けの入口はファイル操作が一級市民の UI、AI 向けの入口は同一のファイル資産に対するセマンティック検索と MCP アクセスです。**この2つが同じ実体を共有していること**が、既存の RAG 製品との差です。既存製品はいずれも「取り込み口」であってエクスプローラーではありません。

| 項目 | 実測 |
| --- | --- |
| 運用時の金銭コスト | **$0**([S0-004](docs/spikes/S0-004-rag-fitness.md)) |
| 実行時の外部通信 | **なし。API キー不要**(初めての起動でのモデルの取得を除く) |
| 初回のモデルダウンロード | 約 200 MB |
| 取り込みの所要時間 | 50 ファイル(16 MB。PDF・Office・画像・テキスト)で約 2 分。PC の性能と、画像やスキャンした PDF の量で変わる |

**「無料」とは書きません。ゼロなのは金銭だけです。** 初回構築には時間とディスクが要ります。

**想定する利用者はエンジニアです。** Filetto を部品として自分のシステムへ組み込む人を対象にしています。その先の利用者(非エンジニア)は、組み込まれたシステムを使い、Filetto に直接触れません。

## セットアップ

```sh
docker compose up -d --build
```

`http://127.0.0.1:8787/` を開き、`data/files` に文書を置くと検索できます。Node.js での動かし方、AI(MCP)からの使い方、設定、アプリへの組み込みは [利用の手引き](docs/setup.md) にあります。**まだ出荷の前の版です。**

2026-10 までの Python + SvelteKit の試作は、旧リポジトリ [Filetto-legacy](https://github.com/Takenori-Kusaka/Filetto-legacy) にあります。

## もっと詳しく

| 知りたいこと | 場所 |
| --- | --- |
| 使い方・設定 | [利用の手引き](docs/setup.md) |
| 何を作るか・なぜ作るか | [企画書](docs/project-brief.md) |
| 受入基準 | [`specs/`](specs/) |
| 技術判断の記録 | [`context/decisions/`](context/decisions/) |
| 実測した調査 | [`docs/spikes/`](docs/spikes/) |

## 開発プロセスについて

本リポジトリは[ピットイン方式](https://takenori-kusaka.github.io/process-compass/phase4-process-design/overview/)(正式名称: AI協調型ソフトウェア開発プロセス標準)で開発します。[準拠テンプレート](https://github.com/Takenori-Kusaka/pit-in-template)の `8804cec` を複製して始めています。

- 開発の規約と次の一手: [`CLAUDE.md`](CLAUDE.md)、`/pit`(`node scripts/gate/next.mjs`)
- プロセスの構成: [`PROCESS-PROFILE.md`](PROCESS-PROFILE.md)(`/process-init` が生成)
- テンプレートの使い方の全文: テンプレートの [README](https://github.com/Takenori-Kusaka/pit-in-template/blob/main/README.md)

2026-12 に、最新のテンプレートから作り直しました。それより前の履歴・Issue・判定記録は旧リポジトリ [Filetto-legacy](https://github.com/Takenori-Kusaka/Filetto-legacy)(参照用)にあります。

## 不具合と脆弱性の報告

不具合は Issue で、脆弱性は [非公開の報告](https://github.com/Takenori-Kusaka/Filetto/security/advisories/new) で受けます。1 人で保守しているため、応答の期限は約束できません。

## ライセンス

コードも文書も MIT License です([LICENSE](LICENSE))。依存する第三者の部品は、それぞれのライセンスに従います。条文は、画面に同梱したものが `/assets/licenses.txt` で、コンテナに入れたものがその中の `/app/THIRD_PARTY_LICENSES.txt` で読めます。
