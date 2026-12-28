# F-002 検索の部品 机上調査(2026-12-28 時点)

- 版・公開日・ライセンスは npm レジストリ(`registry.npmjs.org`)、GitHub API、Hugging Face API を 2026-12-28 に直接引いた値。
- 自分では動かしていない。速度と精度はすべて公開値で、測った者を添える。
- 「漏れ」= 依頼の「実測中」の一覧に無かったもの。

## 1. 埋め込み

### 1.1 Node.js で計算する経路

| 経路 | 版 / 公開日 | ライセンス | Windows x64 の入り方 | 注意 |
| --- | --- | --- | --- | --- |
| `@huggingface/transformers`(実測中) | 4.3.2 / 2026-10-27(next 4.4.0-next.4) | Apache-2.0 | `onnxruntime-node` 1.30.0 を固定で引く | 1.4 を参照 |
| `onnxruntime-node`(実測中) | 1.31.1 / 2026-10-26 | MIT | CPU のバイナリを同梱(展開後 約308MB、全 OS 分)。postinstall がある | [README](https://github.com/microsoft/onnxruntime/blob/main/js/node/README.md) |
| JS のトークナイザ `@huggingface/tokenizers` | 0.3.0 / 2026-12-22 | Apache-2.0 | 純 JS、依存なし | transformers.js 4.3.2 が引くのは ^0.2.0 |
| **漏れ** `tokenizers`(HF 公式の Rust 製) | 1.0.1 / 2026-12-24 | Apache-2.0 | ネイティブ。Node 22 以上 | 1.0 が出たばかり |
| `fastembed`(実測中) | 3.0.0 / 2026-09-24 | MIT | ネイティブ | **状態に問題あり**。1.4 を参照 |
| **漏れ** `openvino-node` | 2026.5.1 / 2026-12-09 | Apache-2.0 | postinstall でランタイムを取得。Windows は x86 のみで ARM は不可 | IR と ONNX を直接読む。トークナイザは別([README](https://github.com/openvinotoolkit/openvino/blob/master/src/bindings/js/node/README.md)) |
| **漏れ** `openvino-genai-node` | 2026.5.1 / 2026-12-09 | Apache-2.0 | 同上 | 文の埋め込みとリランクのパイプラインを持つ。モデルは OpenVINO IR が要る([README](https://github.com/openvinotoolkit/openvino.genai/blob/master/src/js/README.md)) |
| `node-llama-cpp` + GGUF | 3.22.5 / 2026-12-22 | MIT | ビルド済みを optionalDependencies で配る | 1.4 を参照 |
| `onnxruntime-web`(WASM) | 1.31.1 / 2026-10-26 | MIT | ネイティブ不要 | Node での CPU 速度の公開値は未確認 |
| `@wllama/wllama`(llama.cpp の WASM) | 4.1.0 / 2026-12-16 | MIT | ネイティブ不要 | ブラウザ向け。Node での動作は未確認 |
| 静的な埋め込みを JS で直接計算 | — | — | 表引き + 平均だけなので推論エンジンが要らない | 既製の `@yaks/model2vec` 0.2.40(Apache-2.0)、`mini-semantic-search` 0.3.0(MIT)はどちらも利用が少ない |
| `ollama`(JS クライアント) | 0.6.4 / 2026-09-29 | MIT | **別プロセス**(Ollama 本体)が要る | 方針に合わない可能性 |

OpenVINO を挙げた理由: bekko の作者は「CPU では ONNX Runtime を勧めない。Ryzen 9 7950X で OpenVINO が ONNX Runtime の約 6.1 倍」と書いている([カード](https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m))。Python での値で、Node では未確認。mE5-small も同じ条件で OpenVINO を使い 226 docs/s。

### 1.2 モデル(許可型ライセンス)

日本語の検索の値は 3 列。いずれも nDCG@10 × 100。

- **JMTEB Retrieval**: [ruri-v3-30m のカード](https://huggingface.co/cl-nagoya/ruri-v3-30m)の表(JMTEB v1、ruri の作者の測定)。
- **NanoJMTEB-v2**(11 タスクの平均)・**MIRACL ja**: [HAKARI-Bench の生データ](https://huggingface.co/datasets/hakari-bench/results)を取得して、この調査で平均した。GPU・元の精度での値で、量子化した ONNX の値ではない。**HAKARI-Bench は bekko の作者が管理している**(作者自身がカードで断っている)。Nano 版は 1 タスク最大 1 万文書の縮小版。

| モデル | ライセンス | ONNX / GGUF の大きさ | 次元 | 最大長 | 接頭辞 | JMTEB Retr. | NanoJMTEB-v2 | MIRACL ja |
| --- | --- | --- | ---: | ---: | --- | ---: | ---: | ---: |
| (参考)BM25 | — | — | — | — | — | — | 74.65 | 66.01 |
| multilingual-e5-small(実測中) | MIT | fp32 470MB / int8 118MB | 384 | 512 | `query: ` / `passage: ` 必須 | 67.27 | 71.65 | 85.84 |
| **漏れ** ruri-v3-30m | Apache-2.0 | fp32 147MB / int8 37MB([sirasagi62](https://huggingface.co/sirasagi62/ruri-v3-30m-ONNX)。第三者の変換。1.4 を参照) | 256 | 8192 | `検索クエリ: ` / `検索文書: ` | 78.08 | **79.74** | 86.32 |
| **漏れ** ruri-v3-70m | Apache-2.0 | fp32 280MB / int8 71MB([第三者の変換](https://huggingface.co/mochiya98/ruri-v3-70m-onnx)) | 384 | 8192 | 同上 | 79.96 | — | — |
| **漏れ** ruri-v3-130m | Apache-2.0 | fp32 529MB / int8 133MB([onnx-community](https://huggingface.co/onnx-community/ruri-v3-130m-ONNX)) | 512 | 8192 | 同上 | 81.89 | — | — |
| **漏れ** bekko-embedding-v1-a25m(2026-07) | MIT | ONNX 199MB(公式)/ GGUF Q8 137MB(公式) | 384(256/128/64 へ切れる) | 8192 | 不要 | — | 77.73 | 80.22 |
| **漏れ** bekko-embedding-v1-a8m(2026-07) | MIT | ONNX 130MB(公式)/ GGUF Q8 119MB(公式) | 384(同上) | 8192 | 不要 | — | 75.93 | 78.87 |
| **漏れ** granite-embedding-97m-multilingual-r2(2026-04) | Apache-2.0 | fp32 390MB / int8 98MB(公式) | 384 | 32768 | 不要 | — | 73.90 | 83.24 |
| granite-embedding-311m-multilingual-r2 | Apache-2.0 | fp32 1247MB / int8 313MB(公式) | 768(切れる) | 32768 | 不要 | — | 78.06 | 84.09 |
| **漏れ** embeddinggemma-2(2026-09) | **Apache-2.0** | 文章の部分だけで ONNX int8 314MB・q4 174MB([onnx-community](https://huggingface.co/onnx-community/embeddinggemma-2-ONNX))/ GGUF Q8 310MB | 768(512/256/128 へ切れる) | 8192 | `task: search result \| query: ` / `title: … \| text: ` | — | 79.70 | 86.70 |
| harrier-oss-v1-270m(2026-03) | MIT | int8 344MB / q4 205MB([onnx-community](https://huggingface.co/onnx-community/harrier-oss-v1-270m-ONNX)) | 640 | 32768 | クエリだけ指示文 | — | 75.02 | 83.50 |
| bge-m3 | MIT | fp32 2267MB / int8 568MB([Xenova](https://huggingface.co/Xenova/bge-m3)) | 1024 | 8192 | 不要 | — | 79.06 | **89.24** |
| Qwen3-Embedding-0.6B | Apache-2.0 | GGUF Q8 639MB(公式)/ ONNX int8 614MB | 1024(32 まで切れる) | 32k | クエリだけ指示文 | — | 77.32 | 82.69 |
| gte-multilingual-base | Apache-2.0 | 公式の ONNX は無し | 768 | 8192 | カードに記載が見当たらない | — | 74.45 | 85.67 |
| GLuCoSE-base-ja-v2 | Apache-2.0 | **公式の ONNX / GGUF が無い**(safetensors 532MB) | 768 | 512 | `query: ` / `passage: ` 必須 | 73.36 | — | — |
| ruri-small-v2 / base-v2 | Apache-2.0 | 公式の ONNX は無し | 768(small) | 512(small) | `クエリ: ` / `文章: `(small) | 73.94 / 72.33 | — | — |

500MB の目安を fp32 で超え、量子化で収まるもの: ruri-v3-130m、granite-311m、embeddinggemma-2、harrier-270m。bge-m3 と Qwen3-0.6B は int8 でも超える。

派生: `hindsight-ai/hs-embed-1`(MIT、bekko-a25m の派生、ONNX 152MB、2026-10)、`Horizon-Labs/multilingual-embedding-small`(Apache-2.0、bge-m3 の蒸留、int8 269MB、2026-10)。日本語単独の公開値は未確認。

**multilingual-e5 の後継**: `intfloat` の公開モデルは 2024-02 の `multilingual-e5-large-instruct` が最後で、small の後継は無い([一覧](https://huggingface.co/intfloat))。**ruri-v4** も見つからない(HF の検索で 0 件)。

### 1.3 静的な埋め込み(推論エンジン不要)

| モデル | ライセンス | 大きさ | 次元 | NanoJMTEB-v2 | MIRACL ja | 注意 |
| --- | --- | --- | ---: | ---: | ---: | --- |
| **漏れ** bekko-static-embedding-v1(2026-09) | MIT | int8 512次元 103MB / 1024次元 206MB | 1024(32 まで切れる) | 65.38 | 68.64 | 接頭辞不要。語順を見ない |
| static-embedding-japanese(2025-01) | MIT | fp32 134MB / int8 34MB | 1024(32 まで切れる) | — | — | JMTEB v1 の Retrieval 67.92([カード](https://huggingface.co/hotchpotch/static-embedding-japanese)) |
| **漏れ** blink-multilingual-64M(2026-11) | MIT | int8 64MB | 256 | — | — | [カード](https://huggingface.co/minishlab/blink-multilingual-64M) |
| **漏れ** shimmer-multilingual(2026-12) | MIT | 26MB | 未確認 | — | — | MIRACL dev(全文書)の ja は 35.81、同じ表の BM25 は 19.04([カード](https://huggingface.co/minishlab/shimmer-multilingual))。縮小版の値とは比べられない |
| potion-multilingual-128M | MIT | 512MB | 256 | 51.61 | 46.00 | 日本語では BM25 を大きく下回る |

静的なモデルは、上の NanoJMTEB-v2 では BM25(74.65)を下回る。bekko の作者も「長い文書の検索では BM25 が強い」と書いている。

### 1.4 落とし穴(根拠つき)

- **fastembed 3.0.0**: 依存が `onnxruntime-node` 1.21.0 の固定と `@anush008/tokenizers` `^0.0.0`(npm の `dependencies`)。その `@anush008/tokenizers` は npm で **deprecated**(「archived。huggingface/tokenizers を使え」)。README のモデルの一覧に **multilingual-e5-small は無く**、多言語は multilingual-e5-large だけ([README](https://github.com/qdrant-labs/fastembed-js))。カスタムモデルのテストは在る(`tests/fastembed_custom.test.ts`)。
- **transformers.js は 4.x**: v4 で WebGPU の実行系が書き直された([4.0.0](https://github.com/huggingface/transformers.js/releases/tag/4.0.0))。v3 向けの記事の引数は確かめてから使う。旧名 `@xenova/transformers` は 2.17.2(2024-05)で止まっている。
- transformers.js は、WASM だけを使うときも `onnxruntime-node` が無いと読み込めない([#1963](https://github.com/huggingface/transformers.js/issues/1963)、open)。
- **オフライン**: `env.allowRemoteModels`(既定 `true`)、`env.localModelPath`、`env.cacheDir` で制御する。`cacheDir` の既定は**ライブラリの導入先の `.cache`** なので、`npm ci` で消えうる([env.js](https://github.com/huggingface/transformers.js/blob/main/packages/transformers/src/env.js))。
- **bekko の ONNX は `dtype: "fp32"` を指定する**。既定の `model.onnx` が埋め込みの表だけ int8 の版で、全体を量子化した版は作者が `not_recommended` と名付けている(カード)。
- **node-llama-cpp**: 3.22.4 より前は bge-m3 などで先頭のトークンが付かず、ベクトルがずれた([#683](https://github.com/withcatai/node-llama-cpp/issues/683)、3.22.4 で修正)。
- **ruri-v3 の ONNX は、公式の配布が無く、どれも第三者の変換**。`onnx-community/ruri-v3-30m-ONNX` と `ruri-v3-130m-ONNX` のリポジトリには **`tokenizer.json` が無い**(2026-12-28 に API でファイルの一覧を確認)。モデル ID だけの指定では読み込めないはずなので、元の `cl-nagoya/ruri-v3-30m` の `tokenizer.json` を合わせるか、`sirasagi62` 版(tokenizer.json あり)を使うことになる。動作は未確認。
- `onnxruntime-node` の postinstall は、CUDA などの同梱していないファイルを取りに行く。CPU のバイナリは同梱。`ONNXRUNTIME_NODE_INSTALL=skip` で止められる([install.js](https://github.com/microsoft/onnxruntime/blob/main/js/node/script/install.js))。`openvino-node` は逆に、実行時に要る本体を postinstall で取得する。オフラインの導入では差が出る。
- `onnxruntime-node` の Windows / Node 26 での導入の失敗の Issue は、検索では見つからなかった(無いことの証明ではない)。

### 1.5 ライセンスで使えないもの

| モデル | ライセンス |
| --- | --- |
| sarashina-embedding-v1-1b / v2-1b | Sarashina Model NonCommercial License |
| jina-embeddings-v3 / v5-text-nano / v5-text-small、jina-clip-v2 | CC-BY-NC-4.0 |
| NexteraBERTv2-JaEn 系 | CC-BY-NC-4.0 |
| embeddinggemma-300m(初代) | Gemma 独自の条件(許可型ではない)。**2 は Apache-2.0** |
| LFM2 / LFM2.5 の埋め込み・ColBERT | `lfm1.0`(独自の条件。本文は未確認) |
| Nemotron-3-Embed-1B | `openmdw-1.1`(本文は未確認)。ライセンスとは別に 2.3GB で大きさが合わない |
| sentence-bert-base-ja-mean-tokens-v2 | CC-BY-SA-4.0 |

## 2. 日本語の全文検索

### 2.1 単語へ分ける部品(JS / WASM / ネイティブ)

| 部品 | 版 / 公開日 | ライセンス | 形 | 状態・注意 |
| --- | --- | --- | --- | --- |
| `kuromoji`(実測中) | 0.1.2 / **2018-03-19** | Apache-2.0 | 純 JS、IPADIC 同梱 | **保守は止まっている**。リポジトリの最終 push は 2023-11。「not maintained now?」の Issue([#44](https://github.com/takuyaa/kuromoji.js/issues/44)、2020)。利用者辞書は未対応([#18](https://github.com/takuyaa/kuromoji.js/issues/18)、open) |
| **漏れ** `kuromojin` | 3.1.0 / 2026-11-21 | MIT AND Apache-2.0 | 純 JS、依存なし、辞書同梱(展開後 約5.1MB) | textlint の部品。**3.x は kuromoji.js に依存しない独自の解析器**で、出力は kuromoji 0.1.2 と同じと書く([README](https://github.com/textlint/kuromojin)) |
| kuromoji の派生 | `@patdx/kuromoji` 1.0.4(2024-11)、`@faanau/kuromoji` 0.2.1(2026-08)、`kuromoji.ts` 1.1.1(2026-05) | Apache-2.0 | 純 JS | どれも利用は少ない |
| **漏れ** `lindera`(ネイティブ) | 7.4.3 / 2026-12-24 | MIT | napi。Windows x64 / arm64 のビルド済みあり | 更新が最も活発。**辞書は同梱せず** GitHub Releases から取る(IPADIC 10MB、UniDic 44MB、SudachiDict 125MB) |
| `lindera-wasm`(実測中) | 7.4.3 / 2026-12-24 | MIT | WASM(`--target web`) | 6.0 で名前が変わった。2.3 を参照 |
| **漏れ** `@nikkei/napi-sudachi` | 0.12.0 / 2026-07-16 | Apache-2.0 | napi。Windows x64 あり | sudachi.rs のバインディング。README が空で、辞書の入手方法は未確認 |
| **漏れ** `sudachi-ts` | 0.2.0 / 2026-12-03 | Apache-2.0 | 純 TS、辞書は別 | README が「early development」と断る |
| `sudachi`(WASM) | 0.1.5 / 2021-08 | Apache-2.0 | WASM | 更新停止 |
| **漏れ** `@libraz/suzume` | 0.10.1 / 2026-12-04 | Apache-2.0 | WASM | 検索語の抽出が目的。MeCab とは単位が違う(「経済成長」を 1 語にする)([README](https://github.com/libraz/suzume)) |
| `@joycodetech/vaporetto-wasm` | 0.6.5-wasm.3 / 2026-06-22 | MIT | WASM、モデルは別(BSD-3) | 非公式のビルド |
| `tokana` | 0.1.2 / 2026-04-29 | MIT | 純 TS、辞書は自分で変換 | 利用は少ない |
| `budoux` | 0.11.0 / 2026-12-17 | Apache-2.0 | 純 JS | 改行位置(文節)のための道具で、検索語の単位ではない |
| `Intl.Segmenter`(実測中) | Node 組み込み | — | ICU | 辞書の差し替えはできない |

**使えない**: `kusamoji` 1.2.2 は BUSL-1.1。`lunr-languages` 1.24.0 は MPL-1.1(許可型の外)。`tiny-segmenter` 0.2.0(2016)は npm のライセンス欄が外部 URL への参照。

### 2.2 辞書のライセンス

| 辞書 | ライセンス | 出典 |
| --- | --- | --- |
| IPADIC | NAIST と ICOT の独自の文面。使用・複製・再配布を認める。著作権表示と条文の同梱が条件。**SPDX の MIT / BSD / Apache ではない** | [kuromoji の NOTICE](https://github.com/takuyaa/kuromoji.js/blob/master/NOTICE.md) |
| UniDic 2.1.2 | BSD / GPL / LGPL の三重。BSD を選べる | [lindera の NOTICE](https://github.com/lindera/lindera/blob/main/lindera-unidic/NOTICE.txt) |
| SudachiDict | Apache-2.0(一部は UniDic 由来で BSD の表示が要る) | [lindera の NOTICE](https://github.com/lindera/lindera/blob/main/lindera-sudachidict/NOTICE.txt) |

IPADIC は kuromoji・kuromojin・lindera(IPADIC)のどれでも付いてくる。「許可型だけ」の方針に含めるかは、人が決める事項。

### 2.3 SQLite FTS5 と `node:sqlite`

手元の Node 26.13.0 を実行して確認: SQLite 3.54.0、`ENABLE_FTS5` あり。`node:sqlite` は **Stability 1.2(Release candidate)** で、まだ安定版ではない([文書](https://nodejs.org/docs/latest-v26.x/api/sqlite.html))。

| 手段 | 版 / 公開日 | ライセンス | `node:sqlite` から |
| --- | --- | --- | --- |
| 組み込みの `trigram`(実測中) | SQLite 同梱 | Public Domain | 使える。**3 文字未満の検索語は 1 件も当たらない**([SQLite の文書 4.3.4](https://www.sqlite.org/fts5.html#the_trigram_tokenizer))。「契約」「請求」などの 2 文字語が落ちる |
| JS で分けて空白でつなぎ `unicode61` へ入れる | — | — | 使える(拡張は不要) |
| JS の関数で FTS5 のトークナイザを登録 | — | — | 文書にその API は無い(`function()` は SQL 関数だけ) |
| **漏れ** `lindera-sqlite`(拡張) | 7.4.3 / 2026-12 | MIT | 文書の上では可能。Windows x64 / arm64 の DLL を配布(約1MB、辞書は別)。**入口の関数名 `lindera_fts5_tokenizer_init` の指定が必須**([導入](https://github.com/lindera/lindera-sqlite/blob/main/docs/ja/src/guide/installation.md))。Node は `loadExtension(path, entryPoint)` を持つ |
| **漏れ** `sqlite-vaporetto`(拡張) | 0.4.0 / 2026-04-25 | MIT OR Apache-2.0(モデルは BSD-3) | 同上。Windows x64 の DLL とモデル込みの版(6MB)を配布。**作者自身が「同じ語句が常に同じ形で分割される保証は無く、全文検索には向かない場合がある」と注意している**([README](https://github.com/hotchpotch/sqlite-vaporetto)) |
| `sqlite-better-trigram`(拡張) | 0.0.6 / 2026-04-27 | npm は Public Domain。GitHub にライセンスの検出なし | CJK を 1 文字ずつに分ける。`LIKE` / `GLOB` の索引は効かない([README](https://github.com/streetwriters/sqlite-better-trigram)) |

拡張の 3 つを Node 26 + Windows で読み込む動作は、どれも**未確認**(実測の候補)。拡張には `new DatabaseSync(path, { allowExtension: true })` が要る(既定は `false`)。

### 2.4 全文検索のライブラリ

| ライブラリ | 版 / 公開日 | ライセンス | 日本語 |
| --- | --- | --- | --- |
| MiniSearch | 7.3.0 / 2026-12-22 | MIT | 既定は空白と句読点で切るだけ。`tokenize` を差し替えられる([README](https://github.com/lucaong/minisearch)) |
| Orama | 3.1.18 / 2025-12-19 | Apache-2.0 | `@orama/tokenizers/japanese`(experimental)。**中身は `Intl.Segmenter("ja")`**([ソース](https://github.com/oramasearch/orama/blob/main/packages/tokenizers/src/japanese.ts))で、単体で測る `Intl.Segmenter` と同じ分け方。npm の公開は 1 年止まっているが、リポジトリは動いている |
| FlexSearch | 0.8.212 / 2025-09-06 | Apache-2.0 | `Charset.CJK` がある。順位づけは独自の段階(resolution)方式で、BM25 の点数を返すかは未確認 |
| **漏れ** `@harperfast/fulltext`(Tantivy 0.27) | 0.9.1 / 2026-12-18 | Apache-2.0 | Windows x64 のビルド済みあり。README の解析器は英語用(`english@2`)で、**日本語の記載は無い** |
| `@oxdev03/node-tantivy-binding` | 0.3.3 / 2026-08-23 | MIT | tantivy-py の移植。Windows x64 あり。日本語の形態素解析の記載は無い。検索は同期で主スレッドを止めると README が書く。利用は少ない(週 68) |
| `wink-bm25-text-search` | 3.1.2 / 2022-11 | MIT | 更新停止。前処理を差し替える型 |

Tantivy 系に lindera を組み込んだ npm の配布物は見つからなかった。

### 2.5 落とし穴

- **lindera の名前と辞書**: 6.0.0 で npm の名前が変わり、旧名(`lindera-nodejs`、`lindera-wasm-web` など)は deprecated([6.0.0](https://github.com/lindera/lindera/releases/tag/v6.0.0))。辞書込みの WASM(`lindera-wasm-nodejs-ipadic` 2.0.0、`lindera-wasm-ipadic-nodejs` 2.3.4)は **2026-03 で止まった旧版**だが、週 2.5 万件ほど落とされていて検索で先に当たる。
- **lindera の 7.0.0 は 6.2.0 以前の辞書を読まない**(形式の版が 3 へ。[7.0.0](https://github.com/lindera/lindera/releases/tag/v7.0.0))。同じ版で未知語と空白の扱いも変わり、分かち書きの結果が変わる。**版を上げたら索引の作り直しが要る**。
- lindera と SQLite 拡張は、辞書と DLL を npm の外(GitHub Releases)から取る。取得・検証・同梱の手順を自分で持つことになる。

## 3. ベクトル検索

| 部品 | 版 / 公開日 | ライセンス | 索引 | 状態・注意 |
| --- | --- | --- | --- | --- |
| BLOB + JS の総当たり(実測中) | — | — | 無し | — |
| `sqlite-vec`(実測中) | **0.1.9 / 2026-03-31**(alpha 0.1.10-alpha.4 / 2026-05-18) | MIT OR Apache-2.0 | 総当たり。alpha に DiskANN・IVF・rescore | **1.0 は出ていない**。README は「pre-v1, so expect breaking changes」。**2026-05-18 から push が無い** |
| **漏れ** `@photostructure/sqlite-vec` | 2.1.1 / 2026-10-10 | MIT OR Apache-2.0 | 総当たり | 会社が保守する fork。Windows arm64 と musl も配布、postinstall なし([README](https://github.com/photostructure/sqlite-vec)) |
| `vlasky/sqlite-vec` | push 2026-12-23 | (元と同じ) | 総当たり | もう 1 つの fork。npm での配布は未確認 |
| **漏れ** `@sqliteai/sqlite-vector` | 1.2.0 / 2026-11-01 | **Apache-2.0**(LICENSE.md を確認) | 量子化した総当たり | 1.0 は 2026-05-25。Windows x64 の DLL を npm で配布。普通の表の BLOB の列をそのまま使う |
| `usearch` | 2.26.5 / 2026-10-18 | Apache-2.0 | HNSW | `node-gyp-build`。Windows x64 のビルド済みを同梱(2.7MB、arm64 は無し) |
| `hnswlib-node` | 3.0.0 / 2024-03-11 | Apache-2.0 | HNSW | **install が `node-gyp rebuild`** で、必ず C++ のビルド環境が要る。Windows での失敗の Issue が open([#176](https://github.com/yoshoku/hnswlib-node/issues/176)) |
| `@lancedb/lancedb` | 0.42.1 / 2026-11-30 | Apache-2.0 | IVF 系・HNSW 系 | Windows x64 / arm64 あり。SQLite の外に別の保存先ができる |
| **漏れ** `@harperfast/hnsw` | 0.4.1 / 2026-12-21 | Apache-2.0 | HNSW(ファイルへの永続、追記・削除) | Windows x64 のビルド済みあり。新しい |
| **漏れ** `@zvec/zvec` | 0.9.0 / 2026-12-07 | Apache-2.0 | 複数。全文検索と統合検索も内蔵 | 1.0 前。日本語の扱いは未確認 |
| `faiss-node` | 0.5.1 / 2023-10-15 | MIT | — | 更新停止 |
| `sqlite-vss` | 0.1.2 / 2023-08-06 | MIT OR Apache-2.0 | — | 更新停止(sqlite-vec が後継) |

`node:sqlite` での拡張: sqlite-vec の公式文書は Node 23.5.0 以上での使い方(`{ allowExtension: true }` + `sqliteVec.load(db)`)を示す([文書](https://alexgarcia.xyz/sqlite-vec/js.html))。Node 26 + Windows での動作は未確認。

### 3.1 総当たりで足りるかの公開の数値

| 規模 | 方式 | 1 回の検索 | 機械 | 出典 |
| --- | --- | ---: | --- | --- |
| 100万件 × 128次元 | sqlite-vec vec0 の総当たり | 33〜35ms | M1 Mac mini 8GB | [作者の記事(2024-08)](https://alexgarcia.xyz/blog/2024/sqlite-vec-stable-release/index.html) |
| 100万件 × 128次元 | numpy の総当たり | 136ms | 同上 | 同上 |
| **10万件**、192〜1024次元、**ディスク上** | sqlite-vec vec0 の総当たり | **75ms 未満** | 同じ記事の別の試験(機械は明記なし) | 同上 |
| **100万件**、192次元、**ディスク上** | 同上 | 192ms(3072次元では 8.52s) | 同上 | 同上 |
| 50万件 × 960次元 | sqlite-vec vec0 の総当たり | 87〜89ms | M1 Mac mini 8GB | 同上 |
| 100万件(raw 2930MB ≒ 768次元) | sqlite-vector FLOAT32 の全走査 | 484ms | Apple M5 Pro | [README](https://github.com/sqliteai/sqlite-vector) |
| 上の sqlite-vector と同じ | sqlite-vector INT8(メモリに載せる) | 37.6ms(recall@20 99.5%) | 同上 | 同上 |
| 10万件 × 1000次元 | LanceDB の索引なし | 20ms 未満 | 未確認 | [文書](https://docs.lancedb.com/faq/faq-oss) |

- LanceDB の文書は「約 10 万行以下なら、索引は要らないことが多い」と書く。sqlite-vec の作者も「数十万件までは総当たりで足りる」という立場。
- 計算量は 件数 × 次元 に比例する。384 次元 × 10 万件は 3840 万要素で、上の 768 次元 × 100 万件の約 1/20。**JS での総当たりの公開値は見つけていない**(実測の担当の値が要る)。

### 3.2 sqlite-vec 0.1.9 の未修正の不具合(どれも open)

- 0 ベクトルとの余弦距離が NaN になり、KNN の並びが壊れる([#391](https://github.com/asg017/sqlite-vec/issues/391))。
- とても小さい値のベクトルで余弦距離が ±Infinity([#324](https://github.com/asg017/sqlite-vec/issues/324))。正規化済みのベクトルなら起きにくいはず(推測)。
- partition key を `IN (...)` で絞ると、k 件ではなく m × k 件が順不同で返る([#393](https://github.com/asg017/sqlite-vec/issues/393)。Windows 11 で再現、alpha でも同じ)。**権限やフォルダでの絞り込みに使うと当たる**。
- `LIMIT k OFFSET o` で件数が黙って減る([#392](https://github.com/asg017/sqlite-vec/issues/392))。ページ送りで当たる。
- 保守の状況を問う Issue が open のまま([#226](https://github.com/asg017/sqlite-vec/issues/226)。最後の書き込みは 2026-12-08)。

## 4. 統合検索の融合

| 出典 | 対象 | 結果 |
| --- | --- | --- |
| Bruch ほか [arXiv:2210.11934](https://arxiv.org/abs/2210.11934)(ACM TOIS) | BM25 + 密ベクトル | **重みつきの和(凸結合)が RRF を上回る**(同じ領域でも別の領域でも)。RRF は定数に敏感。凸結合は少ない例で重みを決められる。正規化の方法の影響は小さい |
| [OpenSearch](https://opensearch.org/blog/introducing-reciprocal-rank-fusion-hybrid-search/) | BEIR の 6 種、nDCG@10 | RRF は、正規化して足す方式より平均 3.86% 低い(差は 0.47〜8.13%) |
| [Elastic](https://www.elastic.co/search-labs/blog/improving-information-retrieval-elastic-stack-hybrid) | BEIR、BM25 + ELSER | 調整した重みつきの和は平均で RRF を上回るが、結果のばらつきは大きい。約 40 件の正解つきクエリで RRF を超えられた。正解データが無いなら RRF が無難という立場 |
| MIRACL [arXiv:2210.09984](https://arxiv.org/pdf/2210.09984) 表2 | **日本語**(dev)、nDCG@10 | BM25 0.369、mDPR 0.439、統合(正規化 + 重み 0.5)**0.576**。RRF との比較は無い |
| [二次資料](https://www.issoh.co.jp/tech/details/8014/)(元は 2023-12 の個人の実験、尼崎市 QA 784問) | **日本語**、Hit Rate@10 | ベクトル単独 0.8355 に対し、既定の BM25(MeCab)を足すと 0.7819 へ**下がった**。元の記事は読めていない |

- **食い違い**: MIRACL では統合が大きく効き、尼崎市 QA では悪化した。2 つはベクトル側と BM25 側の強さの差が違う(前者は近く、後者は 0.8355 対 0.5918)。弱い側を同じ重みで混ぜると下がる、という説明と合う(この説明は推測)。
- **日本語で RRF と重みつきの和を直接比べた公開の評価は見つからなかった**。自前の正解データで決める必要がある。
- MIRACL の表の日本語の行は、PDF から取り出した行の順番で対応づけた(10 番目)。

## 5. 追加で見つかった関連候補

- **リランカー**: `hotchpotch/japanese-reranker-tiny-v2`(MIT、ONNX int8 30MB)、`xsmall-v2`(MIT、int8 37MB)。ruri-v3-pt-30m が土台で、公式の ONNX がある。融合の後の並べ替えに使える大きさ。速度は未確認。
- **疎ベクトル**: `hotchpotch/japanese-splade-v2` は HAKARI-Bench で NanoJMTEB-v2 77.98 / MIRACL ja 90.62(MIRACL ja は表の中で最高)。MIT、546MB、2024-12、ONNX は無し。
- **同種の製品**: `@tobilu/qmd` 2.9.0(MIT、2026-11-18)。端末の中で BM25 + ベクトル + リランクを行う markdown 向けの検索。日本語向けの fork `@joycodetech/qmd-ja` は Vaporetto の WASM を足している。作りの参考になる。

## 6. 未確認の事項

- Windows x64 + Node 26.13 で、挙げた候補が実際に入って動くか(この調査では何も導入していない)。
- `openvino-node` での埋め込みの速度と、トークナイザの組み合わせ方。
- 量子化した ONNX(int8・q4)の日本語の検索精度。1.2 の値はすべて元の精度のもの。
- JMTEB の公式の順位表([MTEB Leaderboard](https://huggingface.co/spaces/mteb/leaderboard) の Japanese)。画面の中の表で、値を取り出していない。旧 `leaderboard.md` は廃止された。
- `@nikkei/napi-sudachi` の辞書、`@zvec/zvec` と FlexSearch の日本語の質。

## 7. 主な参照 URL

本文の各行に添えた。版と公開日は `https://registry.npmjs.org/<名前>`、モデルは `https://huggingface.co/<ID>` で引き直せる。日本語の値の生データは作業場所の `hakari_ja.json`、集計の手順は `hakari.py`。
