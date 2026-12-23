---
id: S0-021
stage: S0 探索
issue: "S0-018 の「Rust」(Xberg の分)"
status: 実測済み(単一の試行。Lore は測っていない)
verdict: Rust から Xberg 1.5.5 を直接呼ぶプログラムが、コンテナの中でビルドでき、動いた。ビルドには Rust 1.99 以上と cmake・clang が要り、コンパイルに 7 分 45 秒掛かった。実行用のイメージは 303 MB。抽出結果は Python の結果と 12 ファイル中 11 が一致し、残る 1 ファイルは 1 文字だけ違った。モデルの取得後は通信を切っても動く。Rust から Lore を使う形は測っていない
date: 2026-12-23
---

# S0-021 Rust から Xberg を直接呼んだときの実測

[S0-018](./S0-018-lore-js-xberg-node.md) が「確かめていない」とした Rust のうち、Xberg の分です。Xberg は Rust 製で、Rust からはバインディングを介さずにクレートとして使えます。

**本記録は事実だけを示します。どの構成を採るかの判断(G-3)は技術判断者が行います。推奨は書いていません。**

## 結論を先に

| # | 分かったこと |
| --- | --- |
| 1 | クレート `xberg` 1.5.5 は **Rust 1.99 以上**を要する(`cargo` が「requires rustc 1.99」と出す)。この試行の機械の Rust は 1.96.0 でビルドできず、コンテナ(`rust:latest`。rustc 1.100.1)でビルドした |
| 2 | 機能 `ocr` を有効にすると、ビルドの途中で **cmake** が要る(Tesseract と Leptonica をソースからビルドする)。無いと「is cmake not installed?」で失敗する。cmake・clang・libclang-dev・pkg-config を入れるとビルドできた |
| 3 | コンパイルは **7 分 45 秒**(リリースのビルド。依存の取得を含むイメージのビルド全体は 8 分 32 秒)。実行ファイルは 133,916,552 バイト |
| 4 | 実行用のイメージ(`debian:trixie-slim` + 証明書 + 実行ファイル)は **303 MB**。S0-019 の Node.js の構成は 844 MB(ただし Lore を含む。こちらは含まない) |
| 5 | S0-017 と同じ 12 ファイルを抽出し、Python のバインディング(Windows)の出力と **11 / 12 が一致**した。残る 1 ファイル(`scan-kochi-04.pdf`)は文字数が同じで、**1 文字だけ違った**(497 文字目。Python は「查」、Rust は「査」) |
| 6 | 同じファイルを Linux のコンテナの Node.js のバインディングで抽出すると、Python(Windows)と一致した(「查」)。違いは OS ではなく、Rust でソースからビルドした場合に出ている |
| 7 | OCR のモデル(30 MB)を取得した後は、`--network none` でも 12 ファイルすべてを抽出できた(S0-019 と同じ) |

## ビルド

- 機能の指定: `pdf`・`excel`・`office`・`ocr`・`paddle-ocr`
- 1 回目のビルドは、cmake が無く失敗した(106 秒の時点)。道具を足した 2 回目で成功した
- 設定は、Python のバインディングと同じ名前の項目を JSON から読み込ませた(`ExtractionConfig` は serde で読み込める)

## 抽出の結果

### 通信あり(モデルのキャッシュは空)

コンテナの起動から終了まで 0m28.282s。

| ファイル | OCR | 文字数 | ミリ秒 |
| --- | --- | --- | --- |
| fig-digital-01.png | 強制 | 1180 | 8784 |
| fig-digital-02.png | 強制 | 1193 | 2419 |
| fig-kakei-01.png | 強制 | 653 | 1391 |
| fig-kakei-02.png | 強制 | 540 | 914 |
| inashiki-06.docx | 自動 | 1202 | 8 |
| kakei-06.xlsx | 自動 | 19879 | 51 |
| kaminokawa-05.pdf | 自動 | 6666 | 42 |
| kaminokawa-06.pdf | 自動 | 2905 | 12 |
| kochi-01.docx | 自動 | 416 | 7 |
| kochi-14.xlsx | 自動 | 53822 | 110 |
| scan-kaminokawa-03.pdf | 強制 | 1926 | 3668 |
| scan-kochi-04.pdf | 強制 | 3547 | 7144 |

### 通信を切った状態(`--network none`。モデルは取得済み)

コンテナの起動から終了まで 0m20.837s。

| ファイル | OCR | 文字数 | ミリ秒 |
| --- | --- | --- | --- |
| fig-digital-01.png | 強制 | 1180 | 3266 |
| fig-digital-02.png | 強制 | 1193 | 2560 |
| fig-kakei-01.png | 強制 | 653 | 1320 |
| fig-kakei-02.png | 強制 | 540 | 932 |
| inashiki-06.docx | 自動 | 1202 | 8 |
| kakei-06.xlsx | 自動 | 19879 | 50 |
| kaminokawa-05.pdf | 自動 | 6666 | 43 |
| kaminokawa-06.pdf | 自動 | 2905 | 14 |
| kochi-01.docx | 自動 | 416 | 7 |
| kochi-14.xlsx | 自動 | 53822 | 122 |
| scan-kaminokawa-03.pdf | 強制 | 1926 | 3594 |
| scan-kochi-04.pdf | 強制 | 3547 | 6880 |

## 1 文字の違い

| 実行の形 | 497 文字目の前後 |
| --- | --- |
| Python のバインディング(Windows) | …入札参加資格の再 / 審**查**を除く… |
| Node.js のバインディング(Linux のコンテナ) | 同上(Python と全文が一致) |
| Rust でソースからビルド(Linux のコンテナ) | …入札参加資格の再 / 審**査**を除く… |

「查」は CP932 に無い字(S0-020 が数えた混入の 1 つ)、「査」は日本語の字です。この 1 か所では、Rust でビルドした場合のほうが日本語の字を返しました。原因(推論の裏方の違い、ビルドの設定の違いなど)は確かめていません。配布されているバインディングと、ソースからビルドしたものとで、OCR の結果が 1 文字の単位で変わりうることを示します。

## 確かめていないこと

- **Rust から Lore を使う形**。独立した SDK は無い(S0-016)。本体を git の依存として組み込む形、C API を呼ぶ形のどちらも試していない
- **1 文字の違いの原因**と、ほかのファイルやほかの設定での差の大きさ
- **機能 `ocr` を外した場合**(`paddle-ocr` だけ)にビルドの道具が要らなくなるか、実行ファイルがどれだけ小さくなるか
- **musl(Alpine)や静的なリンク**でのビルド、arm64
- **差分のビルドの時間**(2 回目以降)。今回は何も無い状態からの 1 回だけ
- **Windows でのビルド**(機械の Rust が 1.96.0 のため試していない)

## 関連

- [S0-016](./S0-016-language-and-framework.md) — 部品の調査
- [S0-017](./S0-017-xberg-extraction.md) — Xberg(Python のバインディング)での抽出
- [S0-018](./S0-018-lore-js-xberg-node.md)・[S0-019](./S0-019-container.md) — Node.js とコンテナ
- [S0-020](./S0-020-glyph.md) — 字形の混入
- `S0-021-scripts/result.json` — 結果

## 再現の手順

PR の規則の検査が、文書の置き場の下のコードを製品のコードとして数えるため、ファイルとして置かずにここへ載せます。

`Cargo.toml`:

```toml
[package]
name = "xberg-rs-probe"
version = "0.0.0"
edition = "2021"

[dependencies]
xberg = { version = "1.5.5", features = ["pdf", "excel", "office", "ocr", "paddle-ocr"] }
tokio = { version = "1", features = ["rt-multi-thread", "macros"] }
serde_json = "1"
```

`src/main.rs`:

```rust
// S0-021: Rust から Xberg を直接呼び、S0-017 と同じ 12 ファイルを抽出する
use std::{fs, path::Path, time::Instant};
use xberg::{extract, ExtractInput, ExtractionConfig};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let (corpus, out) = (Path::new(&args[1]), Path::new(&args[2]));
    let docs = ["fig-digital-01.png", "fig-digital-02.png", "fig-kakei-01.png", "fig-kakei-02.png", "inashiki-06.docx", "kakei-06.xlsx",
        "kaminokawa-05.pdf", "kaminokawa-06.pdf", "kochi-01.docx", "kochi-14.xlsx", "scan-kaminokawa-03.pdf", "scan-kochi-04.pdf"];
    let mut rows = Vec::new();
    for d in docs {
        let force = d.starts_with("scan-") || d.ends_with(".png");
        let config: ExtractionConfig = serde_json::from_value(serde_json::json!({
            "use_cache": false, "force_ocr": force, "output_format": "plain",
            "ocr": { "enabled": true, "backend": "paddle-ocr", "language": ["ja"], "paddle_ocr_settings": { "language": "japan" } }
        }))?;
        let t = Instant::now();
        let (text, err) = match extract(ExtractInput::from_uri(corpus.join(d).to_string_lossy().to_string()), &config).await {
            Ok(o) => (o.results.iter().map(|r| r.content.clone()).collect::<Vec<_>>().join("\n"), None),
            Err(e) => (String::new(), Some(e.to_string())),
        };
        fs::write(out.join(format!("{d}.txt")), &text)?;
        rows.push(serde_json::json!({ "doc": d, "ocr": force, "chars": text.chars().count(), "ms": t.elapsed().as_millis() as u64, "error": err }));
    }
    println!("{}", serde_json::to_string(&rows)?);
    Ok(())
}
```

Dockerfile:

```dockerfile
FROM rust:latest AS build
RUN apt-get update && apt-get install -y --no-install-recommends cmake clang libclang-dev pkg-config && rm -rf /var/lib/apt/lists/*
WORKDIR /p
COPY Cargo.toml ./
COPY src ./src
RUN cargo build --release 2>&1 | tail -25
RUN ls -la target/release/xberg-rs-probe
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /p/target/release/xberg-rs-probe /usr/local/bin/xberg-rs-probe
CMD ["xberg-rs-probe", "/corpus", "/out"]
```
