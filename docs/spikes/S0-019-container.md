---
id: S0-019
stage: S0 探索
issue: "S0-016 の実測の候補 7(配布の形に近いコンテナ)と、S0-017 の「外部通信の有無」"
status: 実測済み(単一の試行。Node.js の構成だけ)
verdict: Ubuntu 24.04 + Node.js 22 のコンテナで、Lore(オフライン)と Xberg が動いた。イメージは 844 MB。OCR のモデル(30 MB)を取得した後は、通信を切った状態(--network none)でも OCR を含む抽出が成功した。モデルが無い状態で通信を切ると、OCR を要するファイルだけが失敗する
date: 2026-12-23
---

# S0-019 コンテナの中で Xberg と Lore を動かしたときの実測(通信の有無を含む)

[S0-016](./S0-016-language-and-framework.md) の実測の候補 7(配布の形に近い構成)と、[S0-017](./S0-017-xberg-extraction.md) が「確かめていない」とした「モデルの取得より後の外部通信の有無」の実測です。企画の制約「実行時の外部通信なし」(品質条件 QC-01。初回のモデル取得を除く)に関わります。

**本記録は事実だけを示します。どの構成を採るかの判断(G-3)は技術判断者が行います。推奨は書いていません。**

## 結論を先に

| # | 分かったこと | 根拠 |
| --- | --- | --- |
| 1 | Ubuntu 24.04(glibc 2.39)+ Node.js 22 のコンテナで、Lore 0.16.0(JavaScript の SDK、`offline: true`)の作成・保存 2 回・履歴・過去の版の取り出しが成功した | 下の「Lore」 |
| 2 | 同じコンテナで、Xberg 1.5.5 が `.docx`・テキスト層のある PDF・`.xlsx`・スキャン PDF・画像を抽出した。文字数は S0-017(Windows)と同じ | 下の「Xberg」 |
| 3 | **OCR のモデルを取得した後は、`--network none` でも OCR を含む抽出が成功した** | 下の「通信を切った状態」 |
| 4 | **モデルが無い状態で `--network none` にすると、OCR を要するファイル(スキャン PDF・画像)だけが失敗する**(0 文字。エラーは Hugging Face からの取得の失敗)。OCR を要さないファイルは成功する | 同上 |
| 5 | イメージの大きさは **844 MB**(`docker images` の表示)。取得される OCR のモデルは 30 MB(コンテナの `/root/.cache` の大きさ) | `S0-019-scripts/result.json` |

## 構成

末尾の Dockerfile のとおりです。Ubuntu 24.04 に Node.js 22 を入れ、`@lore-vcs/sdk@0.16.0` と `@xberg-io/xberg@1.5.5` を `npm install` しただけのイメージです。埋め込みのモデル、検索、Filetto のコードは含みません。小さくする工夫(多段のビルド、土台の変更)はしていません。

- イメージのビルド: 80.5 秒(土台の取得を含む 1 回目)
- `docker image inspect` の `Size` は 212,669,483 バイトを返した。`docker images` の表示(844 MB)と違う理由は確かめていない

## Lore

| 操作 | 結果 | ミリ秒 |
| --- | --- | --- |
| repositoryCreate | 成功 | 44 |
| save v1 | 成功 | 115 |
| save v2 | 成功 | 79 |
| fileHistory | 成功 | 24 |
| fileWrite(最初の版) | 成功 | 14 |

操作の合計は 277 ミリ秒、コンテナの起動から終了まで 0m1.847s。スクリプトは [S0-018](./S0-018-lore-js-xberg-node.md) の `probe.mjs` と同じです。

## Xberg

5 ファイル(`.docx`・テキスト層のある PDF・神エクセル・スキャン PDF 3 ページ・文字の少ない図)を、1 つのコンテナの中で 2 回ずつ抽出しました。設定は S0-017 と同じです。

### 通信あり(モデルのキャッシュは空。1 回目にモデルを取得する)

コンテナの起動から終了まで 0m17.770s。

| 回 | ファイル | 文字数 | ミリ秒 | エラー |
| --- | --- | --- | --- | --- |
| 1 | kochi-01.docx | 416 | 12 |  |
| 1 | kaminokawa-06.pdf | 2905 | 14 |  |
| 1 | kochi-14.xlsx | 53822 | 148 |  |
| 1 | scan-kaminokawa-03.pdf | 1926 | 10185 |  |
| 1 | fig-kakei-02.png | 540 | 998 |  |
| 2 | kochi-01.docx | 416 | 11 |  |
| 2 | kaminokawa-06.pdf | 2905 | 13 |  |
| 2 | kochi-14.xlsx | 53822 | 128 |  |
| 2 | scan-kaminokawa-03.pdf | 1926 | 3695 |  |
| 2 | fig-kakei-02.png | 540 | 895 |  |

### 通信を切った状態(`--network none`。モデルは取得済み)

上の実行で埋まったキャッシュ(名前つきのボリューム)を付けて、通信を切って実行しました。コンテナの起動から終了まで 0m11.261s。

| 回 | ファイル | 文字数 | ミリ秒 | エラー |
| --- | --- | --- | --- | --- |
| 1 | kochi-01.docx | 416 | 13 |  |
| 1 | kaminokawa-06.pdf | 2905 | 12 |  |
| 1 | kochi-14.xlsx | 53822 | 136 |  |
| 1 | scan-kaminokawa-03.pdf | 1926 | 4217 |  |
| 1 | fig-kakei-02.png | 540 | 1000 |  |
| 2 | kochi-01.docx | 416 | 6 |  |
| 2 | kaminokawa-06.pdf | 2905 | 11 |  |
| 2 | kochi-14.xlsx | 53822 | 126 |  |
| 2 | scan-kaminokawa-03.pdf | 1926 | 4574 |  |
| 2 | fig-kakei-02.png | 540 | 963 |  |

### 通信を切った状態(`--network none`。モデルは無い)

キャッシュを付けずに、通信を切って実行しました。コンテナの起動から終了まで 0m6.966s。

| 回 | ファイル | 文字数 | ミリ秒 | エラー |
| --- | --- | --- | --- | --- |
| 1 | kochi-01.docx | 416 | 13 |  |
| 1 | kaminokawa-06.pdf | 2905 | 14 |  |
| 1 | kochi-14.xlsx | 53822 | 135 |  |
| 1 | scan-kaminokawa-03.pdf | 0 | 2638 | OCR error: OCR failed on all 3 page(s); first failure: Plugin error in 'paddle-ocr': Failed to download 'v6/re… |
| 1 | fig-kakei-02.png | 0 | 517 | Plugin error in 'paddle-ocr': Failed to download 'v6/rec/small/model.onnx' from xberg-io/paddleocr-onnx-models… |
| 2 | kochi-01.docx | 416 | 5 |  |
| 2 | kaminokawa-06.pdf | 2905 | 12 |  |
| 2 | kochi-14.xlsx | 53822 | 135 |  |
| 2 | scan-kaminokawa-03.pdf | 0 | 2409 | OCR error: OCR failed on all 3 page(s); first failure: Plugin error in 'paddle-ocr': Failed to download 'v6/re… |
| 2 | fig-kakei-02.png | 0 | 310 | Plugin error in 'paddle-ocr': Failed to download 'v6/rec/small/model.onnx' from xberg-io/paddleocr-onnx-models… |

## 確かめていないこと

- **モデルをイメージへ同梱する形**。同梱すれば初回の取得も要らなくなる見込みだが、試していない(PaddleOCR の設定に、キャッシュの置き場を指定する項目 `cache_dir` がある。Python のバインディングの `PaddleOcrConfig` の定義で見た。動作は確かめていない)
- **通信を切らない状態で、モデルの取得のほかに通信が起きるか**。通信を切っても成功することは確かめたが、通信ができる状態で何を送受信するかは監視していない
- **Node.js 以外の構成**(Python・Go・Rust)のイメージの大きさと起動時間。比べる対象が無い
- **埋め込みと検索を含めた大きさと時間**。調査記録の Python の構成は、モデルのディスク使用量が約 1.04 GB(S0-004)
- **arm64**、Alpine(musl。Lore は musl 用の配布物が無い。S0-016)
- **常駐するサービスとしての起動時間とメモリ**。今回は 1 回の実行で終わるスクリプトだけを測った
- **Windows のフォルダのバインドマウントでのファイル監視**(S0-016 の候補 8)。コーパスは読み取り専用でマウントしただけ

## 関連

- [S0-016](./S0-016-language-and-framework.md) — 部品の調査と、実測の候補
- [S0-017](./S0-017-xberg-extraction.md) — Xberg での抽出と RAG 適合性(Windows)
- [S0-018](./S0-018-lore-js-xberg-node.md) — Lore と Xberg を Node.js から呼ぶ(Windows)
- [S0-015](./S0-015-lore-lambda-feasibility.md) — Lore の glibc の要求
- `S0-019-scripts/result.json` — 結果

## 再現の手順

PR の規則の検査が、文書の置き場の下のコードを製品のコードとして数えるため、ファイルとして置かずにここへ載せます。

Dockerfile(`probe.mjs` は S0-018 のもの):

```dockerfile
# S0-019: 配布の形に近いコンテナで、Xberg と Lore(JavaScript の SDK)が動くかを確かめる
# Lore は glibc 2.39 以上を要する(S0-015・S0-016)ため、Ubuntu 24.04(glibc 2.39)を土台にする
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y --no-install-recommends nodejs && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN npm init -y >/dev/null && npm install @lore-vcs/sdk@0.16.0 @xberg-io/xberg@1.5.5 && npm cache clean --force
COPY probe.mjs xberg-probe.mjs ./
CMD ["node", "probe.mjs"]
```

`xberg-probe.mjs`:

```javascript
// S0-019: コンテナの中で Xberg を呼び、抽出の文字数と時間を出す(モデルの取得を含む 1 回目と、2 回目)
import fs from 'node:fs'; import path from 'node:path'; import * as x from '@xberg-io/xberg';
const corpus = process.argv[2]; const docs = ['kochi-01.docx', 'kaminokawa-06.pdf', 'kochi-14.xlsx', 'scan-kaminokawa-03.pdf', 'fig-kakei-02.png'];
const out = [];
for (const round of [1, 2]) for (const d of docs) {
  const force = d.startsWith('scan-') || /\.png$/.test(d);
  const cfg = { ...x.extractionConfigDefault(), useCache: false, forceOcr: force, outputFormat: 'plain', ocr: { enabled: true, backend: 'paddle-ocr', language: ['ja'], paddleOcrSettings: { language: 'japan' } } };
  const s = Date.now(); let chars = 0, err = null;
  try { const r = await x.extract(x.extractInputFromUri(path.join(corpus, d)), cfg); chars = (r.results ?? []).map((e) => e.content ?? '').join('\n').length; } catch (e) { err = String(e?.message ?? e).slice(0, 200); }
  out.push({ round, doc: d, chars, ms: Date.now() - s, err });
}
console.log(JSON.stringify(out));
```

実行(コーパスのフォルダを `/corpus` へ読み取り専用で付ける):

```bash
docker build -t filetto-s0019:node .
docker run --rm filetto-s0019:node node probe.mjs
docker run --rm -v <コーパス>:/corpus:ro -v s0019-cache:/root/.cache filetto-s0019:node node xberg-probe.mjs /corpus
docker run --rm --network none -v <コーパス>:/corpus:ro -v s0019-cache:/root/.cache filetto-s0019:node node xberg-probe.mjs /corpus
docker run --rm --network none -v <コーパス>:/corpus:ro filetto-s0019:node node xberg-probe.mjs /corpus
```
