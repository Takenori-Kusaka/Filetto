---
id: S0-016
stage: S0 探索
issue: "P-001 未決の論点1(実装の言語とフレームワーク)"
status: 調査のみ(実測なし)。採否は未判定
verdict: 部品の有無を Python / Go / Rust / TypeScript で表にした。MCP の公式 SDK と Lore の公式 SDK は 4 言語とも存在する。Python 以外で公式実装が見つからなかったのは、Docling 本体・ExStruct・RapidOCR(Go / Rust / TypeScript 向け)の 3 つ。S0-004 が 15/15 を実測した取り込みの構成は Python の部品だけで組まれており、ほかの部品へ置き換えた構成の RAG 適合性は未測定
date: 2026-12-22
---

# S0-016 実装の言語とフレームワークを選び直すための部品調査(案)

`context/projects/P-001.md` の未決の論点1(実装の言語とフレームワーク)の調査記録です。2026-08 の時点で「Python のライブラリしか無い」を前提にしていた部品(パーサ・OCR・埋め込み・Lore の SDK)と、その周辺(検索・MCP・REST・WebUI の配信)を、2026-12-22 の時点で調べ直しました。

**本記録は事実と選択肢だけを示します。どの案を採るかの判断(G-3)は技術判断者が行います。推奨は書いていません。**

**実測はしていません。** コードのビルド・実行・性能の計測は 1 件も行っていません。版番号と日付は、2026-12-22 に各レジストリと GitHub の API から取得した値です。性能の数値は、出典に書かれている値だけを引用しています。

## 結論を先に

| # | 分かったこと | 根拠の水準 |
| --- | --- | --- |
| 1 | **MCP の公式 SDK は Python・Go・Rust・TypeScript のすべてが Tier 1** で、4 つとも 2026-12 にリリースがある | 公式の一覧と各リポジトリを確認 |
| 2 | **Lore の公式 SDK は Python・Go・JavaScript/TypeScript・C# の 4 つ**。いずれも Lore の C ライブラリ(`liblore`)を FFI で読み込む薄い層。Rust 用の独立した SDK リポジトリは見つからなかった(本体が Rust で、クレートは crates.io に未公開) | リポジトリと README を確認 |
| 3 | **Docling の本体は Python だけ**。ほかの言語から使う公式の経路は docling-serve(HTTP のサービス)で、公式クライアントは TypeScript と Java。Go・Rust の公式クライアントは見つからなかった | リポジトリと README を確認 |
| 4 | **ExStruct は Python だけ**。ほかの言語への移植は見つからなかった | GitHub の検索で確認 |
| 5 | **RapidOCR の公式リポジトリが持つ実装は Python・C++・JVM・.NET・Android・iOS**。Go・Rust・TypeScript 向けは第三者の小規模な実装だけ | リポジトリのディレクトリ構成と検索で確認 |
| 6 | **multilingual-e5-small の ONNX 推論は 4 言語とも経路がある**。ONNX Runtime の公式バインディングがあるのは Python と JavaScript で、Rust(`ort`)と Go(`onnxruntime_go`・`hugot`)は第三者の実装 | 公式ドキュメントと各リポジトリを確認 |
| 7 | **日本語のトークナイズを含む BM25 は 4 言語とも経路がある**(Rust: tantivy + lindera、Go: bleve + kagome、SQLite FTS5 + lindera-sqlite、Python: janome + bm25s) | 各リポジトリを確認 |
| 8 | **Rust 製の文書抽出エンジン Xberg(旧 Kreuzberg、MIT)が、PDF・Office(旧 `.doc`・`.xls` を含む)・OCR・レイアウト解析を 1 つにまとめ、Rust・Python・Node.js・Go などのバインディングを出している**。日本語文書での RAG 適合性・中国語字形の混入・原文内の位置の取得は未測定 | README と公式ドキュメントの一部を確認 |
| 9 | **S0-004 の 15/15 は「Docling + RapidOCR + ExStruct + xlrd / olefile」の組み合わせで測った値**である。取り込みの部品を 1 つでも置き換える案は、S0-004 の評価セットでの再測定が成立の条件になる | [S0-004](./S0-004-rag-fitness.md) |

## 調べ方

| 対象 | 方法 |
| --- | --- |
| リポジトリの最新リリース・最終 push・ライセンス | GitHub の API(`gh api repos/<owner>/<repo>`、`releases/latest`)。2026-12-22 に取得 |
| パッケージの最新版 | PyPI の JSON API、npm のレジストリ、crates.io の API、`proxy.golang.org`。2026-12-22 に取得 |
| 機能の有無 | 各リポジトリの README と公式ドキュメントの該当ページを読んだ。読んだ範囲を超える事柄は「未確認」と書いた |
| 実装の有無の探索 | GitHub のリポジトリ検索・コード検索、Web 検索 |

表の「保守」の欄は「最新リリースの日付」または「最終 push の日付」です。利用者数や品質の評価ではありません。

## 1. 文書のパース

現在の構成(S0-004): PDF・画像は Docling + RapidOCR、`.xlsx` は ExStruct(`light`)、`.docx`・`.pptx` は Docling、`.xls`・`.doc` は xlrd・olefile。

### Docling とその周辺

| 部品 | 言語 | 版(日付) | ライセンス | 事実 |
| --- | --- | --- | --- | --- |
| [Docling](https://github.com/docling-project/docling) | Python | v2.159.1(2026-12-16) | MIT(モデルは個別のライセンス) | 本体は Python のパッケージ。PyPI の要件は Python 3.10 以上 |
| [docling-serve](https://github.com/docling-project/docling-serve) | Python(HTTP のサービス) | v1.43.0(2026-12-14) | MIT | Docling を API として動かす公式のサービス。v1 の API を「stable」と記載。既定のポートは 5001。配布イメージは `docling-serve-cpu` が **4.4 GB**、`docling-serve` が 4.4 GB(arm64)/ 8.7 GB(amd64)と README に記載。Containerfile はビルド時に `layout tableformer picture_classifier rapidocr easyocr` のモデルを取得してイメージへ入れる |
| [docling-ts](https://github.com/docling-project/docling-ts) | TypeScript | `@docling/docling-client` 2.159.0(2026-12-15) | MIT | docling-serve の公式クライアントと、Docling の JSON 出力の型定義。**パースの実装ではない** |
| [docling-java](https://github.com/docling-project/docling-java) | Java | v0.8.2(2026-12-17) | MIT | docling-serve のクライアント(README を確認) |
| [docling-pdf](https://github.com/docling-project/docling-pdf)(docling-parse の後継) | C++(Python・C・C++・Rust から利用可と記載) | dpdf-v0.1.0(2026-12-17) | MIT | テキストを持つ PDF から文字・語・行と座標を取り出す。**OCR はしない**(README に明記)。レイアウト解析・表構造の認識は含まない |
| Go 用・Rust 用の docling-serve クライアント | — | — | — | **見つからなかった**。探した場所: GitHub の `docling-project` 配下、GitHub のリポジトリ検索(`docling go client`、`docling rust`)。HTTP の API を直接呼ぶか、OpenAPI から生成する形になる(生成の成否は未確認) |

docling-serve の OCR の種類・プリセットは環境変数とリクエストで選べると設定の文書にある([configuration.md](https://github.com/docling-project/docling-serve/blob/main/docs/configuration.md))。**F-002 基準7 の `force_full_page_ocr` と RapidOCR の指定を docling-serve のリクエストで再現できるか、応答の JSON に `prov`(ページ番号・矩形)が残るかは未確認**です。

### ExStruct

| 部品 | 言語 | 版(日付) | ライセンス | 事実 |
| --- | --- | --- | --- | --- |
| [ExStruct](https://github.com/harumiWeb/exstruct) | Python | v0.9.1(2026-11-16) | BSD-3-Clause | `light` モードは Excel COM も LibreOffice も使わず、`.xlsx` / `.xlsm` の OOXML を直接読む(README に明記)。出力はセル・表の候補・印刷範囲など |
| ほかの言語への移植 | — | — | — | **見つからなかった**。探した場所: GitHub のリポジトリ検索(`exstruct`)。同名の別物だけが出た |

ExStruct を使わない場合、`.xlsx` のセルを読む部品はあります(下の表)が、ExStruct が行う「表の候補の検出」に当たる処理は自前の実装になります。S0-004 では openpyxl(セルを読むだけ)の構成が 14/15、ExStruct の構成が 15/15 でした。

### Python 以外のパース部品

| 部品 | 言語 | 版(日付) | ライセンス | 対象と事実 |
| --- | --- | --- | --- | --- |
| [Xberg](https://github.com/xberg-io/xberg)(旧 Kreuzberg の後継と README に記載) | Rust(バインディング: Python・Node.js・Go・Java・C#・WASM・C FFI など 15 種と記載) | v1.5.5(GitHub 2026-11-30、crates.io / npm / PyPI 2026-12-02) | MIT | README の記載: `.pdf`・`.docx`・`.doc`・`.xlsx`・`.xls`・`.pptx`・`.ppt` を含む 116 形式。OCR は Tesseract・PaddleOCR(ONNX Runtime)・Candle・VLM。レイアウトは PP-DocLayout-V3・RT-DETR、表構造は TATR・SLANet。ライブラリ・CLI・REST API(`xberg serve`)・MCP サーバー・Docker の形で動く。**PaddleOCR のモデルは初回の使用時に自動で取得する**と OCR の文書にある([docs.xberg.io/guides/ocr](https://docs.xberg.io/guides/ocr/))。事前に配置する方法は読んだ範囲に無かった(文書の末尾 18,000 字は未読) |
| [calamine](https://github.com/tafia/calamine) | Rust | 0.40.0(2026-12-07) | MIT | Excel 系(`.xlsx`・`.xls` など)のセルの読み取り。表の候補の検出は無い(未確認。README を開いていない。推測) |
| [excelize](https://github.com/qax-os/excelize) | Go | v2.11.1(2026-11-02) | BSD-3-Clause | `.xlsx` の読み書き。旧 `.xls` の対応は未確認 |
| [pdfium-render](https://github.com/ajrcarey/pdfium-render) | Rust(PDFium のバインディング) | 0.9.8(2026-12-19) | MIT OR Apache-2.0 | PDF の描画とテキストの取り出し。レイアウト解析は無い(推測) |
| [go-pdfium](https://github.com/klippa-app/go-pdfium) | Go(PDFium のバインディング) | v1.22.0(2026-12-16) | MIT | 同上 |
| [go-fitz](https://github.com/gen2brain/go-fitz) | Go(MuPDF のバインディング) | v1.28.3(最終 push 2026-11-13) | AGPL-3.0 | Filetto は AGPL-3.0 のため、ライセンスの組み合わせは人の確認事項 |
| [docx-rs](https://github.com/bokuweb/docx-rs) | Rust | 0.4.22(2026-07-21) | MIT | `.docx` の読み書き |
| [pdf.js](https://github.com/mozilla/pdf.js)(`pdfjs-dist`) | JavaScript | 6.5.438(2026-11-01) | Apache-2.0 | PDF のテキストと座標。レイアウト解析は無い |
| [mammoth](https://www.npmjs.com/package/mammoth) | JavaScript | 1.13.1(2026-12-05) | BSD-2-Clause | `.docx` から HTML・テキスト |
| [officeparser](https://www.npmjs.com/package/officeparser) | JavaScript | 8.9.1(2026-12-17) | MIT | Office 文書のテキスト(機能の詳細は未確認) |
| exceljs | JavaScript | 4.4.0(2023-10-19) | MIT | 最新リリースが 2023-10。SheetJS(`xlsx`)は npm のレジストリに最新版が無い(レジストリの照会が失敗。配布元の現状は未確認) |
| [Apache Tika](https://github.com/apache/tika) | Java(サーバーとして呼ぶ) | 版は未確認(最終 push 2026-12-21) | Apache-2.0 | JVM のコンテナが 1 つ増える形になる |

**Docling と同じ水準の「レイアウト解析 + 表構造 + 読み順」を Python 以外で 1 つにまとめているのは、見つけた範囲では Xberg だけでした。** Xberg の日本語文書での抽出結果を Docling と比べた資料は見つけていません(公式サイトにベンチマークのページがあると README に書かれていますが、開いていません。未確認)。

## 2. OCR(日本語)

現在の構成: RapidOCR(S0-004)。S0-006 の推奨は「RapidOCR の既定 + 字形正規化」。

| 部品 | 言語 | 版(日付) | ライセンス | 事実 |
| --- | --- | --- | --- | --- |
| [RapidOCR](https://github.com/RapidAI/RapidOCR) | Python(同じリポジトリに `cpp`・`jvm`・`dotnet`・`android`・`ios` のディレクトリ) | v3.10.1(2026-12-08) | Apache-2.0 | PaddleOCR のモデルを ONNX へ変換して動かす。推論エンジンは ONNX Runtime・OpenVINO・MNN・PaddlePaddle・PyTorch・TensorRT から選ぶ。`python/rapidocr/default_models.yaml` に `japan` を含むモデルの定義がある(コード検索で確認。中身は未読) |
| RapidOCR の Go 実装 | Go | — | — | **公式のものは見つからなかった**。第三者の [chennqqi/go-rapidocr](https://github.com/chennqqi/go-rapidocr)(最終 push 2026-10-28、スター 3)がある。内容は未確認 |
| RapidOCR の Rust 実装 | Rust | — | — | **公式のものは見つからなかった**。第三者の [White-NX/rapidocr-rs](https://github.com/White-NX/rapidocr-rs)(最終 push 2026-11-21、スター 8)がある。内容は未確認 |
| [oar-ocr](https://github.com/GreatV/oar-ocr) | Rust(`ort` を使用) | v0.12.0(2026-12-17) | Apache-2.0 | PP-OCRv3〜v6 の検出・認識、PP-StructureV3・PP-DocLayout のレイアウト、表構造を ONNX で動かす。モデルは初回に取得するか、ONNX のバイト列を埋め込んで読み込める(README)。モデル一覧に日本語専用として載っているのは `japan_pp-ocrv3_mobile_rec.onnx`(PP-OCRv3)。PP-OCRv5 以降の既定モデルが日本語を含むかは未確認 |
| [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) | Python | v3.8.0(2026-12-03) | Apache-2.0 | RapidOCR・oar-ocr・Xberg の PaddleOCR 系が使うモデルの元 |
| [ppu-paddle-ocr](https://www.npmjs.com/package/ppu-paddle-ocr) | TypeScript | 6.12.0(2026-12-14) | MIT | 第三者の実装。内容は未確認 |
| [@gutenye/ocr-node](https://www.npmjs.com/package/@gutenye/ocr-node) | TypeScript | 1.4.9(2026-09-19) | MIT | 第三者の実装。内容は未確認 |
| [Tesseract](https://github.com/tesseract-ocr/tesseract) | C++(各言語にバインディング) | 5.5.6(2026-12-19) | Apache-2.0 | S0 では測っていない。Go の gosseract は最新リリースが 2023-09、tesseract.js は v7.0.0(2025-12-15) |
| YomiToku | Python | v0.16.3(2026-11-19) | CC BY-NC-SA 4.0(P-001 の記載) | 商用不可のため対象外(P-001) |

**ONNX Runtime の言語バインディング**: 公式の導入ページが挙げるのは Python・C++・C・C#・Java・JavaScript(Web・Node.js・React Native)・Objective-C で、Julia・Ruby・Rust は「community projects」へのリンクです。**Go は載っていません**([onnxruntime.ai/docs/get-started](https://onnxruntime.ai/docs/get-started/))。

中国語字形の混入(S0-006)は、モデルと辞書に依る性質です。**RapidOCR 以外の実装(oar-ocr・Xberg の PaddleOCR 系・TypeScript の実装)で S0-006 と同じ結果になるかは未測定**です。同じ ONNX のモデルと辞書を読み込めるかどうかも未確認です。

## 3. 埋め込みの推論(multilingual-e5-small)

モデル [intfloat/multilingual-e5-small](https://huggingface.co/intfloat/multilingual-e5-small) は MIT で、Hugging Face のリポジトリに `onnx/model.onnx`・`onnx/model_O4.onnx`・`onnx/model_qint8_avx512_vnni.onnx`・`onnx/tokenizer.json`・`onnx/sentencepiece.bpe.model` があります(Hugging Face の API で 2026-12-22 に確認)。

| 部品 | 言語 | 版(日付) | ライセンス | 事実 |
| --- | --- | --- | --- | --- |
| [fastembed](https://github.com/qdrant/fastembed) | Python | v0.10.0(2026-12-14) | Apache-2.0 | ONNX Runtime で埋め込みを計算する |
| [onnxruntime](https://github.com/microsoft/onnxruntime) | C++(公式の Python・Node.js ほか) | v1.32.0(2026-11-13)。npm の `onnxruntime-node` は 1.31.1(2026-10-26) | MIT | — |
| [fastembed-rs](https://github.com/Anush008/fastembed-rs) | Rust | v8.0.0(2026-12-16) | Apache-2.0 | 対応モデルの一覧に `intfloat/multilingual-e5-small` がある。推論は `ort`、トークナイズは Hugging Face の `tokenizers`。同期の API で Tokio を要しないと README に記載 |
| [ort](https://github.com/pykeio/ort) | Rust | 2.0.0-rc.15(2026-10-19) | MIT OR Apache-2.0 | ONNX Runtime の Rust ラッパー。**安定版の 2.0.0 は出ておらず、最新は rc**。fastembed-rs・oar-ocr・text-embeddings-inference が使っている |
| [candle](https://github.com/huggingface/candle) | Rust | candle-core 0.11.1(2026-10-31) | MIT OR Apache-2.0 | Rust だけで書かれた推論の基盤。fastembed-rs は一部のモデルで candle を使う。e5-small を candle で動かす経路は未確認 |
| [hugot](https://github.com/knights-analytics/hugot) | Go | v0.9.1(2026-12-12) | Apache-2.0 | ONNX のモデルを Go で動かすパイプライン。バックエンドは「Go だけ(GoMLX。cgo 不要)」「ONNX Runtime(ビルドタグ `ORT`、`libonnxruntime.so` を要する)」「OpenXLA」。`featureExtraction` のパイプラインがある。**e5 のトークナイザ(SentencePiece)を Go だけのバックエンドで扱えるかは未確認** |
| [onnxruntime_go](https://github.com/yalue/onnxruntime_go) | Go | v1.38.0(2026-10-23) | MIT | cgo を要する。README は「onnxruntime 1.31.0 の C API のヘッダを使う」と記載。共有ライブラリを別に置く |
| fastembed-go | Go | v1.0.0(2024-01-31) | MIT | **アーカイブ済み** |
| [transformers.js](https://github.com/huggingface/transformers.js) | JavaScript | 4.3.2(2026-10-27) | Apache-2.0 | [Xenova/multilingual-e5-small](https://huggingface.co/Xenova/multilingual-e5-small) が transformers.js 用として公開されている(最終更新 2025-07-22) |
| fastembed-js | TypeScript | v2.1.0(2025-12-15) | MIT | **アーカイブ済み** |
| [text-embeddings-inference](https://github.com/huggingface/text-embeddings-inference) | Rust(サーバー) | v1.10.1(2026-12-02) | Apache-2.0 | 埋め込みを HTTP で返すサーバー。使う場合はコンテナが 1 つ増える |

同じ ONNX のファイルを読んでも、トークナイズ・プーリング・正規化・`query:` / `passage:` の接頭辞の扱いが実装ごとに違うと、ベクトルが一致しません。**Python の実装と数値が一致するかは未測定**です。

## 4. 全文検索(BM25)とベクトル検索

現在の仕様(F-002): janome の分かち書き + BM25、ベクトルは SQLite の BLOB 列 + NumPy の総当たり、統合比率 3:7。

### 全文検索と日本語のトークナイズ

| 部品 | 言語 | 版(日付) | ライセンス | 事実 |
| --- | --- | --- | --- | --- |
| [janome](https://github.com/mocobeta/janome) | Python | 0.5.3(2026-12-13) | Apache-2.0 | 現在の仕様の分かち書き |
| [bm25s](https://github.com/xhluca/bm25s) | Python | 0.3.17(2026-11-27) | MIT | BM25 の実装 |
| [tantivy](https://github.com/quickwit-oss/tantivy) | Rust | 0.27.0(crates.io 2026-10-17) | MIT | 全文検索のライブラリ。Python 用の [tantivy-py](https://github.com/quickwit-oss/tantivy-py) 0.27.0(2026-10-22)もある |
| [lindera](https://github.com/lindera/lindera) / [lindera-tantivy](https://github.com/lindera/lindera-tantivy) | Rust | 7.4.2(2026-12-11 / 12-12) | MIT | 日本語の形態素解析と、tantivy 用のトークナイザ。npm に `lindera-wasm` 7.4.2(2026-12-11)がある |
| [bleve](https://github.com/blevesearch/bleve) | Go | v2.6.4(2026-11-25) | Apache-2.0 | 全文検索のライブラリ |
| [kagome](https://github.com/ikawaha/kagome) | Go | v2.11.1(2026-11-11) | MIT | 日本語の形態素解析。[blevesearch/blevex](https://github.com/blevesearch/blevex) の `lang/ja` に kagome を使う日本語のアナライザがある(コード検索で確認。blevex の保守の状況は未確認) |
| [SQLite FTS5](https://www.sqlite.org/fts5.html) | C(各言語の SQLite から使う) | — | Public Domain | `bm25()` を持つ。組み込みのトークナイザは `unicode61`・`ascii`・`porter`・`trigram` で、日本語の語の分割をするものは無い。`trigram` は 3 文字未満の検索語に一致しない(公式文書) |
| [lindera-sqlite](https://github.com/lindera/lindera-sqlite) | Rust(SQLite の拡張) | v7.4.2(2026-12-12) | MIT | FTS5 用の日本語のトークナイザ。SQLite の読み込み拡張として使うか、rusqlite のアプリへリンクする。辞書を埋め込んだ配布物がある(README) |
| [Orama](https://github.com/oramasearch/orama) | TypeScript | 3.1.18(2025-12-19) | Apache-2.0(npm の表示) | 最新リリースが 2025-12、最終 push が 2026-10-18。日本語のトークナイザの現状は未確認 |
| kuromoji(npm) | JavaScript | 0.1.2(2018-03-19) | Apache-2.0 | 最新版が 2018 年 |

### ベクトル検索

| 部品 | 言語 | 版(日付) | ライセンス | 事実 |
| --- | --- | --- | --- | --- |
| 総当たり(現在の仕様) | どの言語でも書ける | — | — | F-002 は「同じ DB の BLOB 列 + NumPy の総当たり」と決めている。ライブラリを要しない |
| [sqlite-vec](https://github.com/asg017/sqlite-vec) | C(SQLite の拡張) | v0.1.9(2026-03-31) | MIT OR Apache-2.0 | 最終 push は 2026-05-18。Go 用の `sqlite-vec-go-bindings` は v0.1.6(2024-11-20)で本体より古い |
| [LanceDB](https://github.com/lancedb/lancedb) | Rust(公式の Python・TypeScript・Rust) | v0.42.1(2026-11-30) | Apache-2.0 | 組み込み型。全文検索は Lindera(`lindera/ipadic`・`lindera/unidic`)・ngram・ICU のトークナイザを選べる。Lindera の辞書は初回に取得し、`LANCE_LANGUAGE_MODEL_HOME` で事前配置を指定できる([文書](https://docs.lancedb.com/search/full-text-search))。[lancedb-go](https://github.com/lancedb/lancedb-go) は v0.2.0(2026-11-30)で、`lancedb-c` の共有ライブラリを実行時に読み込み cgo を要しないと README に記載 |
| [USearch](https://github.com/unum-cloud/USearch) | C++(多言語のバインディング) | v2.26.6(2026-10-25) | Apache-2.0 | 近似最近傍探索 |
| [chromem-go](https://github.com/philippgille/chromem-go) | Go | v0.7.0(2024-09-01) | MPL-2.0 | 最新リリースが 2024-09(最終 push は 2026-12-05) |

## 5. MCP サーバーの公式 SDK

仕様の現行版は 2026-07-28 です。公式の一覧([modelcontextprotocol.io/docs/sdk](https://modelcontextprotocol.io/docs/sdk))は TypeScript・Python・C#・Go・Rust・Ruby・Swift を Tier 1、Java を Tier 2、PHP・Kotlin を Tier 3 としています。Tier 1 の要件は「適合試験の合格率 100%」「新しい仕様の版のリリース前に新機能へ対応」「Issue の仕分けを 2 営業日以内」「重大な不具合の解消を 7 日以内」「安定版のリリース」です([SDK Tiers](https://modelcontextprotocol.io/community/sdk-tiers))。

| SDK | 版(日付) | 対応する仕様 | Streamable HTTP / stdio | ライセンス |
| --- | --- | --- | --- | --- |
| [Python](https://github.com/modelcontextprotocol/python-sdk) | GitHub v2.4.1(2026-12-21)、PyPI `mcp` 2.4.0(2026-12-18) | 未確認(README を開いていない) | ADR-0002 の時点(2.3.0)で `streamable_http_app()` を使用。stdio は未確認 | MIT |
| [Go](https://github.com/modelcontextprotocol/go-sdk) | v1.9.1(2026-12-07) | v1.7.0 以降が 2026-07-28 と、2025-11-25 以前の 4 版 | README は両方の存在を前提に書いている。第三者の比較記事([Nodeflare、2026-11](https://nodeflare.tech/blog/mcp-server-go-rust-java-csharp-hosting))は「HTTP で 2026-07-28 を返すには `StreamableHTTPOptions{Stateless: true}` を要し、そうでなければ 2025-11-25 へ下がる」と書いている(一次情報では未確認) | Apache-2.0(MIT からの移行中と LICENSE に記載) |
| [Rust(`rmcp`)](https://github.com/modelcontextprotocol/rust-sdk) | 3.17.0(2026-12-22) | 2026-07-28 と、2025-11-25 以前 | stdio は `transport::stdio`、Streamable HTTP のサーバーは feature で有効化(README)。Tokio を使う | Apache-2.0(同上) |
| [TypeScript](https://github.com/modelcontextprotocol/typescript-sdk) | `@modelcontextprotocol/server` 2.6.0(2026-12-17) | 2026-07-28(v2)。v1 系は v2 のリリース(2026-07-27)から少なくとも 6 か月は修正を受ける | サーバーのライブラリが Streamable HTTP と stdio を持つ。Node.js・Bun・Deno で動く。Express・Fastify・Hono・Node.js HTTP 用の薄いアダプタがある(README) | Apache-2.0(同上) |

Rust の `rmcp` は 2026-07-28 に 3.0.0 が出て、2026-12-22 に 3.17.0 です(crates.io と上の比較記事)。**5 か月で 17 のマイナー版が出ています。**

F-003 基準19〜21(HTTP と stdio の両方で同一のツール定義を提供する)を 1 つのプロセスで満たす構成の実例は、Python 以外では確かめていません。

## 6. Lore の SDK

| 対象 | 版(日付) | 事実 |
| --- | --- | --- |
| [Lore 本体](https://github.com/EpicGames/lore) | v0.16.0(2026-12-16) | MIT。Rust。README は「C/C++・C#・Rust・Go・Python・JavaScript から API を使える」と書いている。pre-1.0 で、0.16.0 のリリースノートに C API の構造体の変更(破壊的変更)がある |
| [Python SDK](https://github.com/EpicGames/lore-python)(`lore-vcs`) | 0.16.0(PyPI 2026-12-16) | MIT。ホイールは `manylinux_2_39_x86_64`・`manylinux_2_39_aarch64`・`macosx_11_0_arm64`・`win_amd64`。**glibc 2.39 以上の要求は S0-015(0.11.0)から変わっていない**(ホイールのタグで確認) |
| [Go SDK](https://github.com/EpicGames/lore-go) | v0.16.0(タグ。最終 push 2026-12-16) | MIT。Go 1.24。**`liblore` の共有ライブラリを実行時に読み込む**。依存は `github.com/ebitengine/purego`(`go.mod` で確認。コード検索で `import "C"` は 0 件)。`go run github.com/EpicGames/lore-go/cmd/fetch-lore-lib` が共有ライブラリを取得し、SHA-256 を照合する。例は「引数なしで完全にオフラインで動く」と書いている(`examples/README.md`) |
| [JavaScript / TypeScript SDK](https://github.com/EpicGames/lore-js)(`@lore-vcs/sdk`) | 0.16.0(npm 2026-12-16) | MIT。依存は `koffi` 2.16.2(FFI)と、プラットフォームごとの任意依存(Linux amd64 / arm64、Windows amd64、macOS arm64)。S0-005 は 0.8.6 で 4 操作を実測済み |
| [C# SDK](https://github.com/EpicGames/lore-dotnet) | 最終 push 2026-12-08 | MIT |
| Rust の SDK | — | **独立した SDK のリポジトリは見つからなかった**(`EpicGames/lore-rust` は存在しない。`EpicGames` 配下の `lore` を含むリポジトリは lore・lore-desktop・lore-dotnet・lore-python・lore-js・lore-go・lore-vs-code-plugin の 7 つ)。本体のクレート `lore` と C API のクレート `lore-capi` は `publish = false` で、crates.io に未公開(crates.io の `lore` 0.1.0 はリポジトリの記載が無い別物)。Rust から使う経路は「git の依存としてクレートを取り込む」か「`liblore` を C API として呼ぶ」の 2 つになる(どちらも未実施。推測) |
| C ライブラリ | v0.16.0 のリリースに `liblore-v0.16.0-<target>.tar.gz` | 対象は `x86_64-unknown-linux-gnu`・`aarch64-unknown-linux-gnu`(汎用と neoverse-512tvb)・`aarch64-apple-darwin`・`x86_64-pc-windows-msvc`。**musl 用(Alpine)の配布物は無い**。`lore-capi` の `crate-type` は `cdylib` と `staticlib` |
| CLI・サーバー | `lore-v0.16.0-*`・`loreserver-v0.16.0-*` | 同じリリースに含まれる。サーバーの接続は QUIC / gRPC(S0-005)。HTTP の公開 API は確認していない |

どの言語の SDK も、同じ `liblore` を読み込む層です。**言語を変えても、Lore の glibc の要求(2.39 以上)と、0.x の間の API の変更は同じように受けます。** Go・JavaScript の SDK で、`offline=True` に当たる指定と 4 操作(保存・履歴・取り出し・版の削除)が 0.16.0 で動くかは未実測です。

複数のプロセスから同じ保管を使う形について、Lore の文書に [shared store](https://github.com/EpicGames/lore/blob/main/docs/how-to/run-parallel-instances-over-a-shared-store.md) と [コンテナ用の machine server](https://github.com/EpicGames/lore/blob/main/docs/how-to/run-a-machine-server-for-containers.md) の手順があります。ADR-0004 案B の「複数のプロセスから同じ保管を触る場合の排他は未確認」に関わる資料ですが、本調査では冒頭だけを読みました。

## 7. REST API・ファイル監視・SQLite・配布

| 観点 | Python | Go | Rust | TypeScript |
| --- | --- | --- | --- | --- |
| REST API | [FastAPI](https://github.com/fastapi/fastapi) 0.168.4(2026-12-21)。ADR-0002 の固定は `>=0.162,<0.163`(2026-10-25)で、約 2 か月でマイナー版が 6 つ進んだ。Starlette は 1.11.2(2026-12-19) | 標準の `net/http`。[chi](https://github.com/go-chi/chi) v5.5.0(2026-10-14)、[echo](https://github.com/labstack/echo) v5.5.0(2026-12-12)、OpenAPI を生成する [huma](https://github.com/danielgtaylor/huma) v2.41.0(2026-11-17) | [axum](https://github.com/tokio-rs/axum) 0.8.9(2026-04-14)。OpenAPI は [utoipa](https://github.com/juhaku/utoipa) 6.0.0(2026-09-22) | [Hono](https://github.com/honojs/hono) v5.0.5(2026-12-22)、[Fastify](https://github.com/fastify/fastify) v5.12.10(2026-12-18)、[Elysia](https://github.com/elysiajs/elysia) 1.4.34(2026-12-19) |
| ファイル監視 | [watchdog](https://github.com/gorakhargosh/watchdog) v7.1.1(2026-11-21)、[watchfiles](https://github.com/samuelcolvin/watchfiles) v1.3.0(2026-09-21) | [fsnotify](https://github.com/fsnotify/fsnotify) v1.10.1(2026-05-04) | [notify](https://github.com/notify-rs/notify) 9.0.1(2026-12-19) | [chokidar](https://github.com/paulmillr/chokidar) 6.0.1(2026-12-10) |
| SQLite | 標準ライブラリ `sqlite3` | [modernc.org/sqlite](https://pkg.go.dev/modernc.org/sqlite) v1.64.0(2026-12-01。cgo 不要)、[mattn/go-sqlite3](https://github.com/mattn/go-sqlite3) v1.14.55(2026-12-13。cgo) | [rusqlite](https://github.com/rusqlite/rusqlite) 0.44.0(2026-12-10) | [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) v13.2.0(2026-11-14)。Node.js・Bun の組み込みの SQLite は未確認 |
| JWT の検証(F-003) | 未確認 | [golang-jwt](https://github.com/golang-jwt/jwt) v5.4.0(2026-11-30) | [jsonwebtoken](https://github.com/Keats/jsonwebtoken) v12.0.0 | [jose](https://github.com/panva/jose) v6.3.1(2026-12-08) |
| 処理系 | 3.10〜(Docling の要件) | go1.27.5 | 1.100.1(2026-11-27) | Node.js LTS v26.15.1、[Bun](https://github.com/oven-sh/bun) v1.5.0(2026-12-18)、[Deno](https://github.com/denoland/deno) v2.9.9(2026-12-09) |
| 単一の実行ファイル | 標準の手段は無い(コンテナで配る) | 標準のビルドが 1 つの実行ファイルを出す | 同左 | `deno compile` が実行ファイルを出し、`--include` で静的ファイルを含められる([文書](https://docs.deno.com/runtime/reference/cli/compile/))。ネイティブのアドオンは `--bundle`(実験的)か `--self-extracting` を要する。Bun の `--compile` と Node.js の単一実行ファイルは文書を開けず未確認 |

**単一の実行ファイルになるかどうかは、共有ライブラリへの依存で決まります。** Lore(`liblore`)と ONNX Runtime(`libonnxruntime`)を同じプロセスで使う場合、Go・Rust でも実行ファイルの隣に共有ライブラリを置く形になります(Go SDK の README、hugot の README)。Rust で `liblore` と ONNX Runtime を静的にリンクできるかは未確認です。

**コンテナのイメージの大きさ・起動時間・常駐時のメモリは、どの言語についても未測定です。** 出典のある数値は次の 2 つだけです。

- docling-serve の CPU 用イメージ: 4.4 GB(docling-serve の README)
- Python + `lore-vcs` 0.11.0 + boto3 のイメージ: 82 MB、Lambda の Init 0.8〜1.9 秒([S0-015](./S0-015-lore-lambda-feasibility.md)。Docling を含まない)

**ファイル監視は言語に依らない制約があります。** Docker Desktop の文書は「Linux のコンテナがファイルの変更イベントを受け取るのは、元のファイルが Linux のファイルシステムにある場合だけ」「Windows のファイルシステムからのバインドマウントは遅い」と書いています([WSL の best practices](https://docs.docker.com/desktop/features/wsl/best-practices/))。Windows のフォルダをコンテナへマウントする使い方では、どの言語の監視ライブラリでもイベントが届かず、定期的な走査を要します(macOS での挙動は未確認)。

## 8. WebUI(SvelteKit の静的出力を続ける場合)

`@sveltejs/kit` は 3.6.0、`@sveltejs/adapter-static` は 4.0.2(どちらも 2026-12-22)。adapter-static は静的ファイルのディレクトリ(既定 `build`)を出力し、SPA にする場合は `fallback` のページを指定します([文書](https://svelte.dev/docs/kit/adapter-static))。出力は HTML・JS・CSS のファイルで、配信する側の言語を問いません。

| サーバーの言語 | 静的出力を載せる方法 | 確認の水準 |
| --- | --- | --- |
| Python | Starlette / FastAPI の `StaticFiles`(ADR-0003 の決定) | ADR-0003 |
| Go | 標準の `embed`(`//go:embed` で `embed.FS` へ取り込み、`http.FileServer(http.FS(...))` で配信)。実行ファイルに画面が入る | [pkg.go.dev/embed](https://pkg.go.dev/embed) を確認 |
| Rust | [rust-embed](https://crates.io/crates/rust-embed) 8.14.0(2026-11-11)、[memory-serve](https://crates.io/crates/memory-serve) 2.4.0(2026-09-17)で実行ファイルへ取り込む。または [tower-http](https://crates.io/crates/tower-http) 0.7.1 でディレクトリを配信 | 版だけ確認。使い方の文書は未読 |
| TypeScript | フレームワークの静的配信(Hono・Fastify など)。`deno compile --include` で実行ファイルへ含められる | Deno の文書だけ確認 |

どの言語でも、SPA の `fallback`(未知のパスへ `index.html` 相当を返す)をサーバー側で 1 か所書く必要があります(推測。各フレームワークでの書き方は未確認)。Node.js は、ADR-0003 と同じくビルドの段だけに置けます。

## 構成の選択肢

各案に共通する前提:

- Lore のつなぎ方(ADR-0004 の案A = `loreserver` を常駐 / 案B = オフライン保管を同じプロセスで扱う)は未採否です。下の「コンテナ数」は「案B のとき / 案A のとき」の順に書きます
- 拡張性の標準([extensibility](../../context/standards/extensibility.md))は、ストレージ・インデクサ・バージョン保管・認証を境界の背後に置くことを求めています。パーサは標準の表に載っていませんが、P-001 の未決の論点3(インデクサ抽象化インターフェース)に含まれます
- WebUI のビルドに Node.js を使う点は、SvelteKit を続ける限り全案で同じです

### 案A: Python のまま

| 項目 | 内容 |
| --- | --- |
| 揃う部品 | 8 項目すべて。Docling・ExStruct・RapidOCR・fastembed または onnxruntime・janome + bm25s・公式 MCP SDK・`lore-vcs`・FastAPI・`sqlite3` |
| 欠ける部品 | なし。単一の実行ファイルにする標準の手段は無い |
| コンテナ数 | 1 / 2 |
| 境界との関係 | 旧実装は `VersionStore` を境界の背後に置いていた。パーサ・OCR・埋め込みは同じプロセスの中の境界になる(プロセスの分離は任意) |
| 1 名で保守する負担 | 言語は Python + TypeScript(画面)。依存の版の追随が要る(FastAPI は約 2 か月でマイナー版 6 つ、Docling は v2.159、`lore-vcs` は 0.11 → 0.16)。イメージは Docling と PyTorch を含む大きさになる(docling-serve の CPU 用で 4.4 GB。Filetto の構成での値は未測定) |
| 成り立つ条件 | S0-004 の構成をそのまま使うこと(15/15 の実測がそのまま根拠になる)。イメージの大きさと起動時間を利用者が受け入れること(未検証) |
| 崩れる条件 | 配布物の大きさ・起動時間・常駐メモリが受け入れられないと分かった場合。後続の Chat / Auth を別の言語で作り、共通の部品を共有したくなった場合 |

### 案B: Go 単体

| 項目 | 内容 |
| --- | --- |
| 揃う部品 | MCP(公式 go-sdk、Tier 1)、Lore(公式 Go SDK。`liblore` を実行時に読み込む)、REST(`net/http`・chi・huma)、SQLite(modernc は cgo 不要)、ファイル監視(fsnotify)、BM25(bleve + blevex の kagome、または FTS5)、ベクトル(総当たり)、画面の埋め込み(`embed`) |
| 欠ける部品 | Docling 相当のパース、ExStruct、RapidOCR の公式実装、ONNX Runtime の公式バインディング |
| 欠けの埋め方 | (1) Xberg の Go バインディング(`github.com/xberg-io/xberg/packages/go/v2`)でパースと OCR をまとめて置き換える。cgo の要否は未確認。(2) PDFium のバインディング + excelize + 第三者の OCR を組み合わせ、レイアウト解析と表の候補の検出を自前で書く。(3) 埋め込みは hugot(Go だけのバックエンド、または ONNX Runtime)。(1)(2) とも S0-004・S0-006・S0-014 の再測定が要る |
| コンテナ数 | 1 / 2 |
| 境界との関係 | パーサ・OCR・埋め込みを Go のインターフェースの背後に置ける。Python の部品へ戻す場合は、境界の実装を HTTP のクライアントへ差し替える形(案D)になる |
| 1 名で保守する負担 | 言語は Go + TypeScript(画面)。第三者の小規模な部品(OCR、ONNX のバインディング)の保守の状況に依る。共有ライブラリ(`liblore`、使う場合は `libonnxruntime`)の版を Go のコードと合わせて管理する |
| 成り立つ条件 | 置き換えたパースと OCR が、S0-004 の評価セットで現在の構成と同じ正答数になり、S0-006 の中国語字形の混入が 0 であること。原文内の位置(F-002 基準29〜34)を取り出せること |
| 崩れる条件 | 上の再測定で正答数が下がる、または字形の混入が出る場合。Xberg の Go バインディングが cgo を要し、Windows・arm64 でのビルドが通らない場合(未確認) |

### 案C: Rust 単体

| 項目 | 内容 |
| --- | --- |
| 揃う部品 | MCP(公式 `rmcp`、Tier 1)、REST(axum)、SQLite(rusqlite)、ファイル監視(notify)、BM25(tantivy + lindera-tantivy、または FTS5 + lindera-sqlite)、埋め込み(fastembed-rs が multilingual-e5-small に対応)、OCR とレイアウト(oar-ocr、または Xberg)、パース(Xberg。Rust が本体)、画面の埋め込み(rust-embed) |
| 欠ける部品 | Docling 本体、ExStruct、RapidOCR の公式実装、Lore の公開された Rust クレート(本体は Rust だが crates.io に未公開) |
| 欠けの埋め方 | (1) パース・OCR・レイアウトを Xberg(同じ言語のライブラリ)で置き換える。(2) `.xlsx` は calamine でセルを読み、表の候補の検出を自前で書くか、Xberg の出力を使う。(3) Lore は git の依存として取り込むか、`liblore` の C API を呼ぶ。(1)(2) とも S0-004・S0-006・S0-014 の再測定が要る |
| コンテナ数 | 1 / 2 |
| 境界との関係 | トレイトで境界を定義できる。Lore のクレートを git の依存にした場合、Lore の内部の API の変更(0.x)を直接受けるため、`VersionStore` の境界の内側に閉じる必要がある |
| 1 名で保守する負担 | 言語は Rust + TypeScript(画面)。`ort` は安定版が無く rc(2.0.0-rc.15)。`rmcp` は 5 か月でマイナー版 17。ビルド時間は未測定。保守者の Rust の習熟度は本調査の範囲外(人の確認事項) |
| 成り立つ条件 | 案B と同じ再測定の条件。Lore を Rust から 4 操作できること(未実測) |
| 崩れる条件 | 案B と同じ。加えて、Lore のクレートを依存に取り込む形が Lore 側の版の更新ごとに壊れる場合 |

### 案D: Go または Rust の中核 + Python のパース用サイドカー

| 項目 | 内容 |
| --- | --- |
| 揃う部品 | 中核(API・MCP・Lore・検索・監視・画面の配信)は案B または案C の「揃う部品」。パース・OCR は Python のサイドカーで現在の構成(Docling・ExStruct・RapidOCR・xlrd・olefile)をそのまま使える |
| 欠ける部品 | サイドカーと中核の間の契約(HTTP またはキュー)。Go・Rust 用の docling-serve の公式クライアント |
| 欠けの埋め方 | (1) サイドカーを docling-serve(公式イメージ、4.4 GB)にする。ExStruct の経路(F-002 基準8)、RapidOCR を直接呼ぶ経路(基準7-2)、`.xls`・`.doc`(基準10)は docling-serve に無いため、別に持つ。(2) サイドカーを自前の小さな Python のサービスにし、S0-004 の 5 経路をすべて中に置く。埋め込みを中核(fastembed-rs・hugot)とサイドカー(Python)のどちらで計算するかは別の選択になる |
| コンテナ数 | 2 / 3 |
| 境界との関係 | パーサがプロセスの境界(HTTP)の背後に置かれ、差し替えの単位がコンテナになる。拡張性の標準の「差し替わる実装は境界の背後に置く」と同じ向き。後から Xberg などへ置き換える場合、中核を変えずにサイドカーだけを替えられる |
| 1 名で保守する負担 | 言語は Go または Rust + Python + TypeScript(画面)の 3 つ。Python の依存の追随(Docling・RapidOCR・ExStruct)は残る。イメージは中核とサイドカーの 2 つをビルドする。サイドカーが落ちた場合の扱い(取り込みだけ止まり、検索と閲覧は続く)を仕様に書く必要がある(受入基準の追加。価値責任者の判断) |
| 成り立つ条件 | サイドカーが現在の構成と同じ出力を返すこと(同じ部品なので、S0-004 の結果を引き継げる見込み。HTTP 越しで `prov` が欠けないことは未確認)。P-001 の未決の論点6(コンテナ構成。単一か複数か)で複数を受け入れること |
| 崩れる条件 | 「`docker compose up` で 1 コンテナ」を要件にする場合。中核を Go・Rust にする利点(配布物の大きさ・起動時間)が、サイドカーのイメージ(数 GB)で打ち消されると判断する場合(イメージの大きさは未測定) |

### 案E: TypeScript(Node.js・Bun・Deno)

| 項目 | 内容 |
| --- | --- |
| 揃う部品 | MCP(公式 TypeScript SDK、Tier 1。Node.js・Bun・Deno で動く)、Lore(公式 `@lore-vcs/sdk`。S0-005 で 4 操作を実測済み、当時 0.8.6)、埋め込み(transformers.js、公式の `onnxruntime-node`)、REST(Hono・Fastify)、SQLite(better-sqlite3)、ファイル監視(chokidar)、ベクトル(LanceDB の公式 TypeScript SDK、または総当たり)、docling-serve の公式クライアント。画面と同じ言語になる |
| 欠ける部品 | Docling 本体、ExStruct、RapidOCR の公式実装。日本語のトークナイズは `lindera-wasm`(7.4.2)か FTS5 の拡張に依る(kuromoji の npm は 2018 年が最新) |
| 欠けの埋め方 | (1) Xberg の Node.js バインディング(`@xberg-io/xberg` 1.5.5)でパースと OCR を置き換える。(2) docling-serve をサイドカーにする(案D と同じ形で、コンテナが 1 つ増える)。(3) pdf.js + mammoth + 第三者の OCR を組み合わせる。(1)(3) は S0-004・S0-006・S0-014 の再測定が要る |
| コンテナ数 | 1 / 2(docling-serve を使うなら 2 / 3) |
| 境界との関係 | インターフェースで境界を定義できる。ネイティブのアドオン(`koffi`・`onnxruntime-node`・`better-sqlite3`・Xberg)が増えるほど、単一の実行ファイルへまとめる手段(`deno compile` の `--bundle` は実験的)に制約が付く |
| 1 名で保守する負担 | 言語は TypeScript の 1 つ。npm の依存の数と供給網の対策(ADR-0003 が挙げた `--ignore-scripts`・版の固定・監視)がサーバー側にも広がる。MCP の SDK は v1 から v2 へ移行済み(2026-07-27)で、旧 v1 の修正は少なくとも 6 か月 |
| 成り立つ条件 | 案B と同じ再測定の条件(Xberg などへ置き換える場合)。または docling-serve のサイドカーを受け入れること |
| 崩れる条件 | 案B と同じ。加えて、ネイティブのアドオンのビルド済みバイナリが対象のプラットフォーム(Linux arm64 など)に無い場合(個別には未確認) |

### 5 案を横に並べた表

| 観点 | A: Python | B: Go | C: Rust | D: 中核 + サイドカー | E: TypeScript |
| --- | --- | --- | --- | --- | --- |
| S0-004 の取り込みの構成をそのまま使えるか | 使える | 使えない | 使えない | 使える(サイドカーの中) | 使えない(docling-serve を足せば一部) |
| S0-004・S0-006・S0-014 の再測定 | 不要 | 要る | 要る | HTTP 越しの確認だけ | 要る |
| MCP の公式 SDK | あり(Tier 1) | あり(Tier 1) | あり(Tier 1) | あり | あり(Tier 1) |
| Lore の公式 SDK | あり | あり | 独立した SDK は無い(本体のクレートは未公開) | 中核の言語に依る | あり |
| コンテナ数(Lore 案B / 案A) | 1 / 2 | 1 / 2 | 1 / 2 | 2 / 3 | 1 / 2 |
| 保守する言語の数(画面の TypeScript を含む) | 2 | 2 | 2 | 3 | 1 |
| イメージの大きさ・起動時間 | 未測定 | 未測定 | 未測定 | 未測定 | 未測定 |

## 次に実測で確かめる候補

どれも 1 件が半日〜2 日の大きさを想定した候補です(見積もりは推測)。実施するかどうかと順序は人が決めます。

| # | 実測の内容 | 関わる案 | 何が分かるか |
| --- | --- | --- | --- |
| 1 | Xberg(CLI または Python バインディング)で S0-004 のコーパスを抽出し、同じ 15 問で RAG 適合性を測る。あわせて S0-006 の字形の検査と、S0-014 の位置の取得(ページ番号・矩形・セル座標)を確かめる | B・C・E | Docling・ExStruct・RapidOCR を Rust の部品へ置き換えられるか。言語に依らず 1 回で測れる |
| 2 | docling-serve の CPU 用イメージを起動し、`force_full_page_ocr` + RapidOCR をリクエストで指定できるか、応答に `prov` が残るか、起動時間・常駐メモリ・イメージの実サイズを測る | D・E | サイドカーに公式イメージを使えるか、自前のサービスを要るか |
| 3 | Lore 0.16.0 を Go SDK・JavaScript SDK・Rust(git の依存、または C API)から呼び、オフラインの保管で保存・履歴・取り出し・版の削除を行う。Python の `lore-vcs` が作った保管を別の言語から開けるかも確かめる | B・C・D・E | `VersionStore` の実装を Python 以外で書けるか |
| 4 | 同じ日本語の文 100 件を Python(現在の実装)・fastembed-rs・hugot・transformers.js で埋め込み、コサイン類似度の差と、S0-003 の 10 クエリの順位の一致を見る | B・C・E | 埋め込みを別の言語へ移しても検索結果が変わらないか |
| 5 | janome・lindera(IPADIC)・kagome で同じ文書を分かち書きし、BM25 の上位の一致を S0-003 の 10 クエリで比べる | B・C・E | トークナイザの差が検索に及ぶか |
| 6 | go-sdk と `rmcp` で、同じツール定義を Streamable HTTP と stdio の両方から返す最小のサーバーを書き、REST の経路と同じプロセス・同じポートに置けるかを確かめる | B・C・D | F-003 基準19〜21 を満たせるか。Go の HTTP で 2026-07-28 の仕様を返す条件 |
| 7 | 各案の最小構成(API + 画面の配信 + SQLite + Lore)でイメージを作り、大きさ・`docker compose up` から応答までの時間・常駐メモリを測る。案A は Docling を含む構成でも測る | 全案 | 配布物の大きさと起動時間の差が、案を分ける大きさかどうか |
| 8 | Windows のフォルダをバインドマウントしたコンテナで、ファイルを置いたときに監視ライブラリへイベントが届くかを確かめ、届かない場合の走査の間隔と負荷を測る | 全案 | 「置いた瞬間」を満たす手段が言語に依らず走査になるか |

## 確かめられなかったこと

| 項目 | 状態 |
| --- | --- |
| すべての部品のビルド・実行・性能 | 未実測。本記録は文書と API の読み取りだけに依る |
| Xberg の日本語文書での抽出の質、PaddleOCR のモデルの事前配置(実行時の外部通信なしの制約を満たす方法)、位置情報の形式、Go バインディングの cgo の要否 | 未確認 |
| docling-serve のリクエストで `force_full_page_ocr` と RapidOCR を指定できるか、応答に `prov` が残るか | 未確認 |
| oar-ocr・第三者の RapidOCR 実装(Go・Rust・TypeScript)が RapidOCR の日本語のモデルと辞書を読めるか、S0-006 の結果を再現するか | 未確認 |
| hugot の Go だけのバックエンドで e5 のトークナイザ(SentencePiece)を扱えるか | 未確認 |
| Lore の Go・JavaScript の SDK(0.16.0)でのオフラインの 4 操作、Rust からの利用、`liblore` の静的リンク、0.16.0 の `liblore` の glibc の要求(Python のホイールのタグは `manylinux_2_39`) | 未実測・未確認 |
| MCP の Python SDK 2.4 の対応する仕様の版と stdio、Go SDK の HTTP の挙動(第三者の記事だけ) | 一次情報では未確認 |
| Bun の `--compile`、Node.js の単一実行ファイル、Node.js・Bun の組み込みの SQLite | 文書を開けなかった(Bun の文書の URL が 404) |
| blevex(kagome のアナライザ)の保守の状況、Orama の日本語のトークナイザ、SheetJS の配布の現状、excelize の旧 `.xls` 対応、calamine の機能の詳細 | 未確認 |
| macOS の Docker Desktop でのバインドマウントの変更イベント | 未確認(Windows / WSL 2 の文書だけ確認) |
| ExStruct・SudachiPy の PyPI の版 | PyPI の JSON の読み取りに失敗。ExStruct は GitHub のリリース(v0.9.1)だけ確認 |
| 各ライブラリの脆弱性の勧告の件数 | 調べていない |
| 保守者の各言語の習熟度、後続の Chat / Auth の言語の方針 | 本調査の範囲外(人の確認事項) |

## 関連

- [P-001](../../context/projects/P-001.md) 未決の論点1・2・3・6
- [S0-003](./S0-003-parser-and-hybrid.md) / [S0-004](./S0-004-rag-fitness.md) / [S0-005](./S0-005-lore.md) / [S0-006](./S0-006-ocr-glyph.md) / [S0-014](./S0-014-position-mapping.md) / [S0-015](./S0-015-lore-lambda-feasibility.md)
- 判断記録 [0002](../../context/decisions/0002-rest-api-framework-fastapi.md) / [0003](../../context/decisions/0003-webui-sveltekit-static.md) / [0004](../../context/decisions/0004-lore-connection-per-deployment.md)
- 設計標準 [extensibility](../../context/standards/extensibility.md)
- 仕様 [`specs/F-001/spec.md`](../../specs/F-001/spec.md) / [`specs/F-002/spec.md`](../../specs/F-002/spec.md) / [`specs/F-003/spec.md`](../../specs/F-003/spec.md)
- 出典(本文に個別の URL を記載): [MCP の SDK 一覧](https://modelcontextprotocol.io/docs/sdk) / [SDK Tiers](https://modelcontextprotocol.io/community/sdk-tiers) / [EpicGames/lore](https://github.com/EpicGames/lore) / [docling-serve](https://github.com/docling-project/docling-serve) / [Xberg](https://github.com/xberg-io/xberg) / [ONNX Runtime の導入ページ](https://onnxruntime.ai/docs/get-started/) / [SQLite FTS5](https://www.sqlite.org/fts5.html) / [Docker Desktop の WSL の best practices](https://docs.docker.com/desktop/features/wsl/best-practices/)
