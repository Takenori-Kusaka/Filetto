---
id: S0-022
stage: S0 探索
issue: "S0-021 の「Rust から Lore を使う形」"
status: 実測済み(単一の試行。CLI を呼ぶ形だけ)
verdict: Lore 0.16.0 の CLI(lore)を、通信を切ったコンテナ(--network none)の中で呼び、リポジトリの作成・保存 2 回・履歴・過去の版の取り出しが成功した。CLI を別のプロセスとして呼ぶ形は、実装の言語に依らず使える。Rust のクレートや C API を直接呼ぶ形は試していない
date: 2026-12-23
---

# S0-022 Lore を CLI から呼んだときの実測(通信を切ったコンテナ)

[S0-021](./S0-021-xberg-rust.md) が「確かめていない」とした「Rust から Lore を使う形」に対する実測です。Lore には Rust・Go 用の扱いやすい入口が揃っていません(Rust は独立した SDK が無い。Go の SDK は、この試行の機械の Go が 32 ビット版のため試せていない。[S0-016](./S0-016-language-and-framework.md)・[S0-018](./S0-018-lore-js-xberg-node.md))。そこで、言語に依らない形として、配布されている CLI を別のプロセスとして呼ぶ形を測りました。

**本記録は事実だけを示します。どの構成を採るかの判断(G-3)は技術判断者が行います。推奨は書いていません。**

## 結論を先に

| # | 分かったこと |
| --- | --- |
| 1 | Lore 0.16.0 の CLI を、`--offline` の指定で、`--network none` のコンテナの中で呼び、リポジトリの作成・保存 2 回・履歴・過去の版の取り出しがすべて成功した(終了コード 0) |
| 2 | 取り出した過去の版(リビジョン 1)の内容は、1 回目に保存した内容(`first 版1`)だった |
| 3 | 1 回の呼び出しは 25〜58 ミリ秒。コンテナの起動から終了まで 0m0.883s。`.~loretemp` の残りは 0 件 |
| 4 | CLI の実行ファイルは 73,507,408 バイト。Ubuntu 24.04 に CLI だけを入れたイメージは 236 MB |
| 5 | Lore の本体のリポジトリには、Rust のクレート `lore`(`repository`・`file`・`revision` などのモジュールを公開)と `lore-capi` がある。ワークスペースの版の表記は `0.15.1-nightly` で、crates.io には公開されていない(S0-016)。この入口を使う形は試していない |

## 操作ごとの結果

| 操作 | 終了コード | ミリ秒 |
| --- | --- | --- |
| リポジトリの作成(`repository create`) | 0 | 58 |
| 1 回目のステージ(`stage`) | 0 | 38 |
| 1 回目のコミット(`commit`) | 0 | 55 |
| 2 回目のステージ | 0 | 37 |
| 2 回目のコミット | 0 | 57 |
| 履歴(`file history`) | 0 | 31 |
| 過去の版の取り出し(`file write --revision 1`) | 0 | 25 |

- 最初の試行は、コマンドの書き方の誤り(`commit -m` は受け付けず、メッセージは位置の引数。`file write` は `--path` で指定する)で失敗した。上の表は書き方を直した 2 回目
- 旧実装(Python)は、保存のたびに SDK の `file_stage` と `revision_commit` を呼び、イベントからリビジョン番号と時刻を受け取っていた。CLI の形では、標準出力の文を読むことになる。出力を機械が読める形(JSON など)にする指定があるかは見ていない

## 確かめていないこと

- **Rust のクレート(git の依存)や C API を直接呼ぶ形**。ビルドできるか、内部の API が版の間でどれだけ変わるかを見ていない
- **CLI の出力を機械が読む形**(リビジョン番号・時刻の取り出し)と、エラーの種別の見分け方
- **呼び出しのたびにプロセスを起こす費用**が、ファイルの更新が続く場面で問題になるか。常駐のサービスとして動かす指定(`lore service`)は試していない
- **版の削除**(`file obliterate`)、保管領域の検証(`repository verify`)、`loreserver` へつなぐ形
- **Go の SDK**、arm64

## 関連

- [S0-005](./S0-005-lore.md) — Lore の採用可否
- [S0-016](./S0-016-language-and-framework.md) — 部品の調査
- [S0-018](./S0-018-lore-js-xberg-node.md) — Lore を JavaScript の SDK から呼ぶ
- [S0-021](./S0-021-xberg-rust.md) — Rust から Xberg を呼ぶ
- `S0-022-scripts/result.json` — 結果

## 再現の手順

PR の規則の検査が、文書の置き場の下のコードを製品のコードとして数えるため、ファイルとして置かずにここへ載せます。

Dockerfile:

```dockerfile
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL -o /tmp/lore.tgz https://github.com/EpicGames/lore/releases/download/v0.16.0/lore-v0.16.0-x86_64-unknown-linux-gnu.tar.gz \
 && mkdir /tmp/l && tar xzf /tmp/lore.tgz -C /tmp/l && install -m 0755 "$(find /tmp/l -type f -name lore | head -1)" /usr/local/bin/lore && rm -rf /tmp/l /tmp/lore.tgz
COPY cli-probe.sh /cli-probe.sh
CMD ["bash", "/cli-probe.sh"]
```

`cli-probe.sh`:

```bash
#!/bin/bash
# S0-022: Lore の CLI を、通信を切ったコンテナの中で呼び、作成・保存 2 回・履歴・過去の版の取り出しを行う
set -u
R=/repo; mkdir -p $R/docs; cd $R
ms() { date +%s%3N; }
step() { local n="$1"; shift; local s=$(ms); out=$("$@" 2>&1); local c=$?; echo "STEP|$n|exit=$c|$(( $(ms) - s ))ms|$(echo "$out" | tr '\n' ' ' | cut -c1-200)"; }
step create lore --offline repository create --repository $R filetto
printf 'first 版1\n' > docs/a.txt
step stage1 lore --offline --repository $R stage docs/a.txt
step commit1 lore --offline --repository $R commit "docs/a.txt"
printf 'second 版2\n' > docs/a.txt
step stage2 lore --offline --repository $R stage docs/a.txt
step commit2 lore --offline --repository $R commit "docs/a.txt"
step history lore --offline --repository $R file history docs/a.txt
step write lore --offline --repository $R file write --path docs/a.txt --revision 1 --output /tmp/v1.txt
echo "READ|$(cat /tmp/v1.txt 2>&1 | tr '\n' ' ')"
echo "LORETEMP|$(find $R -name '*.~loretemp' | wc -l)"
```

実行: `docker build -t filetto-s0022:cli . && docker run --rm --network none filetto-s0022:cli`
