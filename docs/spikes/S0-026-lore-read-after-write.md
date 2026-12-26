---
id: S0-026
stage: S0 探索
issue: "バージョンの保管で、コミットの直後の履歴の読み出しが、まれに「Lore error 79: Not found」「Lore error 80: Address not found」で失敗する(F-001 Task-13 の作業中に検出。PR #36 でやり直しによる回避を入れた)。事業決裁者が 2026-12-26 に「原因を先に調べる」と回答した"
status: 実測済み(Windows 11・Node.js v26.13.0・@lore-vcs/sdk 0.16.0。Linux は WSL2 だけ。Docker は使えなかった。端末でほかの作業が同時に動いており、率は同じバッチの中でだけ比べている)
verdict: Lore は、書き込みの命令の完了を通知する前に、店の索引の書き出し(命令後のフラッシュ)を裏で起動する。読むだけの命令はそのフラッシュを待たないので、書き込みの直後の読み出しが、書き出しと重なると「無い」と返る。失敗は一過性で、失敗した 1,357 回のすべてが 2 回以内のやり直しで読め、保管された内容が壊れた例は無かった。履歴の読み出しに限らず、取り出し・状態の読み出しでも同じ形で起きた。間に repositoryFlush を呼ぶ、または書き込みの命令に storeKeepAlive を付けると 0 回になった。Linux(WSL2)では 9,642 回で 0 回
date: 2026-12-27
---

# S0-026 Lore の書き込みの直後の読み出しが間欠的に失敗する原因

F-001 の版の保管(`src/version/lore/lore-version-store.ts`)の呼び方を決める材料です。調査は、AI の担い手(Claude Code のセッションが起こした別のエージェント)が行いました。結論と推奨は含めません。起こした側のセッションは、最初の切り分け(コミットの直後の `fileHistory` だけが失敗し、20 ms 後のやり直しで読めたこと。約 1,260 回の保管で 3 回)だけを自分で流しており、下の数値は流し直していません。記録の中の `lore-flake/…` は、測ったときの作業用の置き場で、スクリプトはリポジトリに入れていません。

## 0. 要点

- **`waitAsync()` が解決する時点(`END` のイベント)で、書き込みの命令が店(store)へ行う索引の書き出しは終わっていない。** Lore は、命令の完了を通知する**前に**「命令後のフラッシュ(post-command flush)」を裏のタスクとして起動し、そのまま `COMPLETE`・`END` を出す(Lore 0.16.0 のソース `lore/src/call.rs` で確認)。フラッシュの完了を知らせるイベントは無い
- **書き込みの命令は、同じプロセスの前の書き込みのフラッシュを待つが、読むだけの命令は待たない**(同じソースの注記)。失敗するのは「書き込みの命令の直後の、読むだけの命令」だけだった。`fileHistory` に限らず、`fileInfo`・`fileWrite`・`repositoryStatus`・`revisionInfo` も同じように失敗した
- 失敗は一過性。**失敗した 1,357 回のすべてで、やり直しの 1 回目(1,355 回)か 2 回目(2 回)で読めた。** 内容は、確かめた 1,357 回のうち 1,356 回で SHA-256 が一致し、残る 1 回は照合の読み出し自体が同じ一過性のエラーになった(その試行ではやり直しておらず、壊れていたとは言えない。やり直しを入れた後の 260 回はすべて一致)
- **失敗の頻度は、端末の負荷と内容の大きさで大きく変わる。** 1 プロセスだけでは 1,200 回で 0 回、3 プロセス同時で 0.3%、9〜12 プロセス同時で 5〜20%(1 MiB)、8 MiB では 47〜66%。10 バイトでも起きた(2.1%)
- **エラーにならずに、コミット前の状態が返る場合がある**(`fileInfo` で 21 回。「未コミットの追加」として返った)。`fileHistory` では、古い履歴が黙って返った例は 28,972 回で 0 回
- **Linux(WSL2 の ext4、Node 26.15.1)では、9,642 回で 0 回。** Docker は使えなかった(デーモンが動いていない)
- 失敗が 0 回になった呼び方: 書き込みの命令に `storeKeepAlive: true`、環境変数 `LORE_STORE_RETAIN=1`、コミットと読み出しの間に `repositoryFlush`、コミットの後に 20 ms 以上待つ(待つ方法は 0 にはならず 0.3〜0.5% 残った)
- コミットのイベントに、リビジョン番号(`REVISION_COMMIT_REVISION.revisionNumber`)は含まれる。**内容の所在(address)は含まれない**。ただし所在の hash は `fileHash`(作業ファイルのハッシュ)と一致し(331 回中 331 回)、context は同じファイルの版の間で変わらなかった

## 1. 環境と版

| 項目 | Windows | Linux |
| --- | --- | --- |
| OS | Windows 11 Pro 10.0.26300、論理 16 コア(Lore のログ: `Core runtime: 16 workers`) | WSL2 の Ubuntu 24.04(カーネル 6.6.87.1)、8 vCPU、ext4(`/tmp`) |
| Node.js | v26.13.0 | v26.15.1(`/tmp` へ展開した公式の tarball。26.13.0 ではない) |
| SDK | `@lore-vcs/sdk` 0.16.0(`lore.version()` は `0.16.0+3224`)、`sdk-amd64-unknown-windows` | 同 0.16.0、`sdk-amd64-unknown-linux`(コンテナではなく WSL の中で `npm install @lore-vcs/sdk@0.16.0`) |
| Docker | クライアント 29.6.2 は在るが、デーモンへつながらない(`failed to connect to the docker API … dockerDesktopLinuxEngine`)。**使っていない**。Docker Desktop は起動していない | — |

- Lore のソースは、公開リポジトリの v0.16.0 のタグの tarball(`https://codeload.github.com/EpicGames/lore/tar.gz/refs/tags/v0.16.0`)を `lore-src-0.16.0/` へ展開して読んだ
- npm に公開されている SDK の最新は 0.16.0(`npm view @lore-vcs/sdk versions`)。リポジトリには v0.16.1 のタグがある(未公開の版。内容は 6 節)

## 2. 試したこと(スクリプトと引数)

| スクリプト | 役割 |
| --- | --- |
| `lib.mjs` | 共通の関数(SDK の読み込み、イベントの記録、リポジトリの作成)。SDK の所在は環境変数 `LORE_SDK`(既定は製品のリポジトリの `node_modules`) |
| `events.mjs <バイト数>` | 1 回ぶんのイベントの全列を出す(`fileStage`・`revisionCommit`・`fileHistory`・`fileInfo`・`repositoryStatus`・`revisionInfo`) |
| `events2.mjs <バイト数>` | `stats: 2` を付けたステージとコミットのイベント、`fileHash` と所在の hash の比較 |
| `probe.mjs key=value …` | 負荷の試行の本体。1 巡 = リポジトリを作り、`saves` 回「書く → `fileStage` → `revisionCommit` → 読む」。読むのは `read=history\|info\|write\|revinfo\|status\|hash\|none`。失敗したら、エラーの全文・イベントの列・店のファイルの一覧を記録し、読めるまでやり直し(既定: すぐ 1 回、以後 2 ms おき。`sched=product` は製品と同じ 20・40・60・80 ms)、最後に `fileWrite` で取り出して SHA-256 を照合する。`g=`(全命令)・`gw=`(書き込みの命令)・`gr=`(読む命令)で `globals` の引数を足す。`flush=1` はコミットと読み出しの間に `repositoryFlush`。`delay=<ms>` はコミットの後に待つ。`file=new` は保管ごとに新しいファイル。`log=<dir>` で Lore のログを出す |
| `probe4.mjs` | `repositoryCreate` の直後の読み出し、`fileObliterate` の直後の取り出し |
| `batch.sh <名前> <秒> <引数…>` | 同じ引数の `probe.mjs` を 3 プロセス同時に流す(結果は `runs/`) |
| `trio.sh <バッチ> <秒> <名前> <引数> …` | 複数の群(各 3 プロセス)を**同時に**流す。同じバッチの群は同じ負荷の下にある(結果は `runs2/`) |
| `queue1.sh`・`queue3.sh` | 上を順に呼んだ記録 |
| `linux-setup.sh`・`linux-run.sh` | WSL の `/tmp/lore-flake-linux` へ Node と SDK を入れ、`probe.mjs` を 3 プロセスで流す(結果は `runs-linux/`。`/tmp/lore-flake-linux` は終了後に削除した) |

結果の生データ: `runs/`(前半)、`runs2/`(同時に流した比較)、`runs-linux/`、`logs/`(Lore のログ。**絶対パスを含む**)。

### 負荷についての注意(読み方に効く)

- 失敗の頻度は、同時に動いているプロセスの数で桁が変わった。**群の間の比較は、同じバッチ(同時に流した群)の中だけで行っている**。バッチをまたいだ率の比較はしていない
- `runs2/` の b1〜b6 は、止めたつもりの別の待ち行列(`queue2.sh`。削除済み。`batch.sh` を順に呼ぶだけのもの)が動き続けていて、**9 プロセスではなく 12 プロセス**が同時に動いていた(b7 は途中まで)。b8〜b11 は 9 プロセス。`runs/` の `size-64k`・`size-256k`・`size-8m`・`file-new`・`p4` はその待ち行列の結果で、裏で `runs2/` の 9 プロセスが動いていた
- `runs/` の `keepalive-all` と `retain-env` の一部は、Linux の試行(WSL)と同時だった
- 端末では、ほかのエージェントの作業も同時に動いていた(量は分からない)

## 3. 観測

### 3.1 どの呼び出しの完了の待ち方が足りないのか

**(a) SDK の JavaScript の層**(`node_modules/@lore-vcs/sdk/dist/native/index.js` の `callLoreAsync`、`dist/index.js` の `waitAsync`)

- `waitAsync()` の Promise は、ネイティブ側から `END` のイベントが届いたときに解決する(`buildCallbackConfig` の `onEnd` → `resolve(status)`)。戻り値は `COMPLETE` の `status`。0 以外なら `LoreError` を投げる
- JavaScript の層に、待ち方の抜けは見つからなかった。製品の `call()`(`invocation.callback(listener).waitAsync()` を await)は、SDK が用意した完了の合図を最後まで待っている

**(b) ネイティブの層**(Lore 0.16.0 のソース)

- `lore/src/call.rs` の `repository_call_read`・`repository_call_write` は、命令の本体が終わると、`post_command_cleanup(repository)` を呼び、**その後で** `dispatcher.complete(detail)`(`COMPLETE`・`END` を出す)を呼ぶ
- `post_command_cleanup` は `RepositoryContext::try_spawn_post_command_flush` を呼ぶ。これは `lore_spawn_guarded!` で**裏のタスクを起動するだけで、待たない**。タスクの中身は `lore_storage::flush_stores(immutable, mutable, options)`(不変の店を書き出し、成功したら可変の店を書き出す)と、記録の書き戻し
- `repository_call_write` の注記: 「トークンの取得が、プロセス内の書き込みを直列にする。**読み出しはこれを飛ばす**(reads skip this)」。`try_spawn_post_command_flush` の注記: 記録を変えた命令のフラッシュは書き込みのトークンを持ち続けるので「**次の書き込みの命令は、フラッシュ全体を待つ**」
- SDK の型定義(`dist/types/args/index.d.ts` の `LoreGlobalArgs.noBlock`)にも、「書き込みの呼び出しが、**完了した後もまだフラッシュしている**(still flushes after completing)間は…」という記述がある

**(c) 完了を示すイベント・同期して書く設定の有無**

- フラッシュの完了を示すイベントは無い。成功した回と失敗した回で、コミットのイベントの列は同じだった(下の例。失敗の記録 `runs/par3-1m-*.json` の `commitEvents` はすべて `… REVISION_COMMIT_REVISION, METADATA×3, COMPLETE, END` で終わる)
- `globals` の引数のうち関係しそうなもの(型定義の説明による)と、実測の結果:

| 引数 | 型定義の説明(要約) | 実測(同じバッチの基準の群との比較) |
| --- | --- | --- |
| `storeKeepAlive`(`storeKeepAliveSeconds`、既定 10 秒) | 命令の後も店の参照を保ち、同じプロセスの続く呼び出しで開き直さない。その間、店はロックされたままで、**ほかのプロセスは待つ** | 全命令に付ける: 0 / 621(基準 47 / 394)。**書き込みの命令だけ**: 0 / 869(基準 30 / 558)。**読む命令だけ**: 14 / 697(基準 15 / 466。効かない) |
| 環境変数 `LORE_STORE_RETAIN=1` | 命令の後も店を(ロックなしで)保ち、次の呼び出しは、ほかのプロセスが変えたときだけ読み直す | 0 / 509(基準 37 / 419) |
| `noBackgroundFlush` | 店の**裏の索引の書き出し**(遅延フラッシュと退避)を、命令の終わりまで保留する | 書き込みの命令に付ける: 1 / 1,595(3 プロセスの負荷。対になる基準なし)。**0 にならない** |
| `fastFlush` | 索引を一時ファイル経由でなく、その場で書く | 43 / 451(基準 37 / 419)。効かない |
| `syncData` | フラッシュのときに媒体へ同期する | 55 / 334(基準 67 / 325)。効かない |
| `noGc` | 自動の GC を止める | 試していない |

- 命令として `repositoryFlush`(引数なし)と `storageFlush`(店のハンドル用)がある。コミットと読み出しの間に `repositoryFlush` を呼ぶと 0 / 372(基準 47 / 394)、3 プロセスの負荷で 0 / 1,737

**(d) イベントの列の例**(`node events.mjs 1048576`。左の数字は命令の開始からの ms)

```
--- revisionCommit
  21.05 REVISION_COMMIT_BEGIN
  22.38 REVISION_COMMIT_PROGRESS
  25.38 REVISION_COMMIT_PROGRESS   … bytesTotal:1048576
  33.15 REVISION_COMMIT_END
  73.46 REVISION_COMMIT_REVISION   {"repository":…,"branch":…,"revision":"<hash>","revisionNumber":1,"parent":…}
  75.16 METADATA branch / 75.25 METADATA timestamp / 75.42 METADATA message
  76.08 COMPLETE {"status":0,…}
  76.12 END
--- fileHistory
  26.42 FILE_HISTORY {"path":"files/abc","revision":"<hash>","revisionNumber":1,"address":{"hash":"<hash>","context":"<context>"},"size":1048576,"action":1,…}
  28.56 METADATA ×3
  28.86 COMPLETE / 28.90 END
```

失敗した回(`runs/trace-1m-a.json` と `logs/trace-a/lore.log`。時刻は UTC の秒以下):

```
.290 Finished command: lore::file::stage
.291 Executing command: lore::revision::commit
.293 Reusing cached immutable store / Reusing cached mutable store
.338 Store branch-head = e3498f…   .340 Store branch-head-history = …
.355 Finished command: lore::revision::commit (0.06s)      ← ここで COMPLETE・END
.355 [-] Store evictor exiting
.357 Executing command: lore::file::history
.365 Reusing cached mutable store                           ← 可変の店は前の命令のものを再利用。不変の店の再利用の行は無い
.366 Load branch-head …: e3498f…                            ← 新しいコミットの先頭は見えている
.367 [Error] Not found                                      ← その状態(state)を不変の店から読めない
.404 Executing command: lore::file::history(やり直し。成功)
```

- 失敗の時点の店のファイルの一覧(`listing`)では、**可変の店の索引(`mutable/index/*/index_00`)が、失敗の 0〜24 ms 前に書かれている最中**だった。不変の店の索引は 27 ms 以上前に書かれていた
- 成功した回(`logs/t1/lore.log`)の `fileHistory` には「Reusing cached … store」の行が無い(2 つの店とも開き直している)。ログを取った失敗 2 回は、どちらも「可変の店だけ再利用」だった

**(e) エラーの中身**(失敗 1,357 回の内訳。`fileHistory` の場合の例)

```
Lore error 79: Not found
    at lore-storage\src\read.rs:270:17
    at lore-revision\src\immutable.rs:468:18 (reading immutable data)
    at lore-revision\src\state.rs:2012:43 (state data address not found)
    at lore-revision\src\file\history.rs:541:10 (Failed to deserialize state)
```

- 読めなかったのは、いずれも**不変の店の中の、リビジョンの状態を表すデータ**(状態の根・木・ノードのブロックの一覧・差分のブロック)。エラー 80 の所在の context は 0(`<hash>-0000…`)で、ファイルの内容の所在(context がファイルごとの値)ではない
- `fileWrite` ではエラー 88(`revision not found: <番号>`)も出た(リビジョンの番号を引けない)

### 3.2 失敗の条件

**内容の大きさ**(同じバッチの基準 = 1 MiB の群と同時に流した)

| バッチ(同時のプロセス数) | 群 | 保管 | 失敗 | 率 |
| --- | --- | --- | --- | --- |
| b3(12) | 1 MiB(基準) | 456 | 40 | 8.77% |
| b3(12) | 10 B | 522 | 11 | 2.11% |
| b3(12) | 64 KiB | 509 | 11 | 2.16% |
| b4(12) | 1 MiB(基準) | 336 | 39 | 11.61% |
| b4(12) | 256 KiB | 361 | 6 | 1.66% |
| b4(12) | 8 MiB | 190 | 125 | 65.79% |
| b11(9) | 1 MiB | 414 | 38 | 9.18% |
| b11(9) | 8 MiB | 230 | 109 | 47.39% |
| b11(9) | 8 MiB(`sched=product`) | 243 | 113 | 46.50% |

- 10 バイトでも起きる。1 MiB を超えると率が上がる。10 B・64 KiB・256 KiB の間の差は、この標本では区別できない

**負荷**(1 MiB、`fileHistory`、待ちなし)

| 条件 | 保管 | 失敗 | 率 |
| --- | --- | --- | --- |
| 1 プロセスだけ(`runs/base-1m-a.json`) | 1,200 | 0 | 0% |
| 3 プロセス同時(`runs/par3-1m-*`) | 2,481 | 8 | 0.32% |
| 3 プロセス同時 + Lore のログ(`runs/trace-1m-*`) | 1,922 | 2 | 0.10% |
| 6 プロセス同時(`runs/base-again-*`) | 1,313 | 19 | 1.45% |
| 9 プロセス同時(b8〜b10 の基準) | 1,500 | 68 | 4.53% |
| 12 プロセス同時(b1〜b6 の基準) | 2,374 | 268 | 11.29% |

- 依頼にあった「約 1,260 回で 3 回(0.24%)」は、3 プロセス同時の率(0.32%)に近い

**同じファイルの上書きか、新しいファイルか**: b5(12 プロセス)で、同じファイル 67 / 325(20.6%)、保管ごとに新しいファイル 56 / 336(16.7%)。どちらでも起きる。リポジトリの中の何回目の保管かでは、1 回目 622・2 回目 420・3 回目 315(全失敗 1,357 回の内訳。どの回でも起きる)

**コミットの後に待つ**(b6、12 プロセス): 待ちなし 38 / 444(8.56%)、20 ms 2 / 436(0.46%)、60 ms 1 / 389(0.26%)。1 プロセスずつの 3・8・14 ms は合計 1,380 回で 0 回(負荷が低く、差は見えない)

**別の読み方**(コミットの直後、待ちなし)

| バッチ | 読み方 | 保管 | 失敗 | 内訳 |
| --- | --- | --- | --- | --- |
| b7 | `fileHistory`(基準) | 495 | 23 | 79: 19、80: 4 |
| b7 | `fileInfo` | 487 | 33 | 79: 23、**エラーなしで古い状態: 10** |
| b7 | `fileWrite`(取り出して SHA-256 を照合) | 498 | 28 | 80: 13、88: 15。内容の不一致は 0 |
| b8 | `fileHistory`(基準) | 476 | 23 | 79: 16、80: 7 |
| b8 | `repositoryStatus` | 528 | 11 | 79: 11 |
| b8 | `revisionInfo`(`delta: true`) | 537 | 12 | 79: 12 |
| b10 | `fileHistory`(基準) | 466 | 15 | 79: 10、80: 5 |
| b10 | `fileHash`(作業ファイルのハッシュ) | 329 | 0 | — |

- **`fileInfo` の「エラーなしで古い状態」**: `COMPLETE` の `status` は 0 で、`FILE_INFO` が `flagAdded: true`・`size: 0`・`localSize: 1048576` を返した(コミット済みのファイルが「未コミットの追加」として見えている)。`runs/read-info2-*` でも 29 回の失敗のうち 10 回、`runs/read-info-*` で 1 回。すぐのやり直しでは正しい値が返った
- **`fileHistory` で、古い履歴が黙って返った例は無い**(`probe.mjs` は、先頭の `revisionNumber` がコミットのイベントの値と違えば失敗として数える。`fileHistory` の 28,972 回で 0 回)。**製品の `readLatest` は、この照合をしていない**(先頭の番号をそのまま使う)
- `fileHash` は失敗しなかった。この命令がリポジトリの状態を読まないからかは未確認

**コミットのイベントに、リビジョン番号と所在が含まれるか**(`events.mjs`・`events2.mjs`)

- `REVISION_COMMIT_REVISION` に `revisionNumber` と `revision`(リビジョンのハッシュ)が**含まれる**
- 内容の所在(address の hash と context)は、ステージとコミットの**どのイベントにも含まれない**。`stats: 2` で出る `FRAGMENT_WRITE` は大きさとフラグだけ、`REVISION_COMMIT_STATS` は集計だけ
- 所在の hash は、`fileHash`(作業ファイル)の `hash` と一致した(`events2.mjs` で 2 / 2、b10 の `read=hash` で 329 / 329。1 MiB と 300,000 バイトの乱数だけ)。`fileInfo` の `localHash` も同じ値
- 所在の context は、同じファイルの版の間で同じ値だった(`events.mjs`・`events2.mjs` の各 2 版。S0-023 の追記も「context は同じ」)。**ファイルの最初の版の context を、読み出しなしに知る方法は見つけていない**
- 付随して見えたこと: `fileHistory` に `length: 1` を付けても、2 版目の後は 2 件返った(`events.mjs`)。製品は番号で並べ替えて先頭を取っているので、今は影響しない

### 3.3 失敗したとき、データは壊れていないか

| 確かめたこと | 結果 |
| --- | --- |
| 失敗の後、同じ読み出しをやり直して読めたか | 1,357 / 1,357。**1 回目のやり直しで 1,355、2 回目で 2**。3 回以上を要した例は無い |
| すぐ(待ちなし)のやり直しで読めたか(`runs2/` の既定のやり直し。1 回目は待たない) | 1 回目で読めなかったのは 1 回(8 MiB、2 ms 後の 2 回目で読めた) |
| 製品と同じ間隔(20・40・60・80 ms)で、4 回とも読めない例 | **0**(b11 の `sched=product`: 失敗 151 回のうち、1 回目 150、2 回目 1。8 MiB・9 プロセス同時) |
| 失敗から読めるまでの時間(やり直しの読み出し自体の時間を含む) | 最大 329 ms(8 MiB・1 MiB、9〜12 プロセス同時)。3 プロセス同時では 45〜79 ms |
| 失敗の後、そのコミットを `fileWrite` で取り出して SHA-256 を照合 | 1,356 / 1,357 で一致。**不一致は 0** |
| 残る 1 回(`runs/size-8m-b.json`) | 照合の `fileWrite` が `Address not found` になった。その時点の `probe.mjs` は照合をやり直さなかったので、**壊れていたかは分からない**。その後、照合を 50 ms おきにやり直す形へ直し、b11 で 260 回を確かめて、**すべて 1 回目で読めて一致**した |

- 失敗の後に、時間を置いた別プロセスからの読み出し、`repositoryVerifyState` は試していない

### 3.4 ほかの操作にも同じ性質があるか

| 操作 | 結果(`probe4.mjs`、3 プロセス。`runs2/b9-p4-*` は 9 プロセス同時、`runs/p4-*` は別の 9 プロセスと同時) |
| --- | --- |
| `repositoryCreate` の直後の `repositoryStatus`・`revisionHistory` | 209 巡で失敗 0。ソースの `lore-revision/src/repository/create.rs` に「作成では命令後のフラッシュが走らないので、ここでフラッシュする」という注記がある |
| コミットの直後の `fileWrite` | 3.2 の表のとおり失敗する(b7: 28 / 498。`Address not found` と `revision not found`)。取り出せた内容の不一致は 0 |
| `fileObliterate`(2 版目の所在を指定)の直後に、その版を取り出す | 209 巡すべてで読めない(期待どおり)。300 ms 後も読めない |
| 同じ直後に、**消していない版**(1 版目・3 版目)を取り出す | 1 版目: 207 / 209 で成功、**2 回が失敗**(`Lore error 88: revision not found: 1`)し、100 ms 後のやり直しで成功・一致。3 版目: 209 / 209 |
| `fileObliterate` の直後の `fileHistory` | 209 / 209 で 3 件(履歴の行は残る) |
| 書き込みの命令の直後の**書き込みの命令**(`fileStage` → `revisionCommit`、`revisionCommit` → 次の `fileStage`) | 全試行(35,892 回の保管)で、ステージとコミットの失敗は 0 |

- 試行の後片付けで、リポジトリのフォルダを `fs.rmSync` で消せずに残ったものが 1,344 個あった(一時フォルダの下。調査の最後に削除した)。途中で止めたプロセスのぶんを含む。最後の命令の後も Lore がファイルを開いていたためかは未確認

### 3.5 Linux で起きるか

Docker は使えなかった(1 節)。代わりに、同じ端末の WSL2(Ubuntu 24.04)の中で、Linux 用の SDK を入れて同じ `probe.mjs` を流した。リポジトリは ext4 の `/tmp` の下。

| 試行 | 同時のプロセス数 | 読み方・大きさ | 保管 | 失敗 |
| --- | --- | --- | --- | --- |
| `lin-base` | 3(同時に Windows 側で 3) | `fileHistory`、1 MiB | 3,937 | 0 |
| `lin9-1m` | 9(下の 2 つと同時) | `fileHistory`、1 MiB | 2,159 | 0 |
| `lin9-8m` | 9 | `fileHistory`、8 MiB | 1,362 | 0 |
| `lin9-info` | 9 | `fileInfo`、1 MiB | 2,184 | 0 |
| 計 | | | 9,642 | 0 |

- Windows の同じ形(9 プロセス、8 MiB)は 47〜66% だった
- 違い: Node の版(26.15.1 と 26.13.0)、vCPU の数(8 と 16)、ファイルシステム(ext4 と NTFS)、コンテナではなく WSL。Linux の実機・コンテナ・AWS Lambda では試していない

### 3.6 公開の文書・Issue

外部へは何も投稿していない。閲覧したのは、GitHub の公開 API(認証なし)と公開リポジトリの tarball、npm の公開情報だけ。

- **同じ事象(コミットの直後の読み出しが `Not found` になる)の Issue は見つからなかった**。`EpicGames/lore` を「"Address not found"」「"Not found" flush」「post-command flush」「read after commit Windows」「store_keep_alive」で、`EpicGames/lore-js` を「"not found"」(0 件)で検索した
- 近い話題(いずれもサーバ側や別の原因で、この事象そのものではない): #289(コミット中に loreserver を止めると、先頭のリビジョンの状態を読めなくなる。exit 79)、#290(確認応答の後 `flush_delay_seconds` の間に止めると失われる)、#106・#176(サーバの店から参照先が欠ける)、#144(Lore Desktop のブランチの切り替えが `Address not found`)
- 設計の文書(ソースに同梱の `docs/developing/decisions/00024-store-locks-held-per-span-contain-the-repository-lock.md`): 店のロックは「使用の区間」(1 つの命令など)ごとに持つ。**命令の終わりに起動するフラッシュは、終わるまでロックを持つ**。既定(`LORE_STORE_RETAIN` なし)では、店はロックを放した後の最初の使用で必ず読み直す。`store_keep_alive` を付けた呼び出しは、店とロックを保持の窓の間そのまま保つ
- リリースノート(`docs/release-notes.md`): `LORE_STORE_RETAIN=1` の説明。「設定している間は、**以前のビルドのプロセスと店のフォルダを共有しない**こと(変更に気づけず、古いデータを返す)」という注意がある
- 「書き込みの後の読み出しの一貫性」を保証する、または保証しないと明記した文書は見つけていない。3.1 (b) のソースの注記と、`noBlock` の説明(完了の後もフラッシュしている)が、いちばん近い記述
- v0.16.0 から v0.16.1 のタグまでに 39 コミットある。「読むだけの命令に read operation を持たせる(1〜6 of 6 の連作)」「裏のフラッシュがアクセス時刻だけのバケットを飛ばす」が含まれる。**この事象に効くかは未確認**(0.16.1 は npm に無く、試せない)

## 4. 原因についてどこまで言えるか

### 確かめたこと

1. **`waitAsync()` の解決(`END`)は、店の書き出しの完了を意味しない。** Lore は命令後のフラッシュを裏で起動してから完了を通知する(ソース)。失敗した回では、読み出しの命令が始まった時点で、可変の店の索引がまだ書かれている最中だった(ファイルの更新時刻。ログを取った 2 回)
2. **読むだけの命令は、前の書き込みのフラッシュを待たずに走る**(ソースの注記)。書き込みの命令は待つ。実測でも、失敗したのは書き込みの命令の直後の読むだけの命令だけで、書き込みの命令は 35,892 回の保管で 1 度も失敗していない
3. **失敗は、読む側の見え方の問題で、保管された内容は壊れていない**(やり直しで必ず読め、SHA-256 が一致)
4. **フラッシュと重ならなくすると、失敗は 0 になった**: 間に `repositoryFlush` を呼ぶ、書き込みの命令に `storeKeepAlive` を付ける(店を開き直さない)、`LORE_STORE_RETAIN=1`(同)。コミットの後に 20 ms 待つと 1/20 程度に減った
5. **重なる時間が長いほど起きやすい**: 内容が大きい(8 MiB で 47〜66%)、端末の負荷が高い
6. **製品側の待ち方(`call()`)に抜けは無い**。SDK が出す合図は最後まで待っている

### 未確認(推測を含む)

- **読む命令が、なぜ「無い」と判断するのか、その内側の仕組み。** ログを取った 2 回は、読む命令が「可変の店は前の命令のものを再利用し、不変の店は新しく開いた」状態だった。`flush_stores` は不変の店を書き終えてから可変の店を書くので、その間は不変の店の参照だけが先に放されている、という読みはソースと合う。しかし、新しく開いた不変の店が、すでに書かれているはずの状態のデータをなぜ読めないのか(索引の読み込みの失敗を「無い」に丸めているのか、世代の管理の抜けなのか)は、ソースを追い切れていない。`lore-storage/src/read.rs` は、読みの失敗と破損も「Address not found」として返す作りになっている
- **Windows に固有かどうか。** Linux(WSL2)では 9,642 回で 0 回だったが、ファイルの扱いの違い(置き換え・共有)によるのか、単にフラッシュが速くて重ならないだけなのかは切り分けていない。`fastFlush`(一時ファイル経由の置き換えをやめる)は効かなかった。ウイルス対策の常駐の影響も試していない
- **`fileHistory` が、エラーにならずに古い履歴を返すことがあるか。** `fileInfo` では起きた(21 回)。`fileHistory` では 28,972 回で 0 回だが、起きないと言える根拠はソースからは取れていない
- **20 ms・60 ms 待っても失敗が残った理由**(b6)。一方で、失敗の直後のやり直しは、待たなくても 1,357 回中 1,355 回で読めた。「時間が経てば読める」だけでは説明がつかず、失敗した読み出し自体が状態を進めている可能性があるが、確かめていない
- **`storeKeepAlive` と `LORE_STORE_RETAIN` の副作用。** 型定義の説明では、前者は窓(既定 10 秒)の間、ほかのプロセスが店を待つ。後者は以前のビルドとの共有に注意がある。複数のプロセスが同じ保管領域を使う形、保持の窓が切れる前後、AWS Lambda のような凍結のある環境では試していない
- **1 プロセスだけ・低負荷のときの実際の率。** 1,200 回で 0 回だった。製品のテスト(直列)で起きたという報告とは、端末のほかの負荷で説明がつくと見ているが、その時の負荷は分からない
- **v0.16.1 以降で変わるか。**

## 5. 製品側の呼び方として取りうる形(推奨はしない)

いずれも「コミットの直後に、保管したリビジョンの番号と所在を得る」ための形。実測は、断りが無ければ Windows・1 MiB・`probe.mjs`。

| # | 形 | 実測でどこまで確かめたか | 確かめていないこと |
| --- | --- | --- | --- |
| 1 | **いまの形**: 直後に `fileHistory`、失敗したら 20・40・60・80 ms でやり直す(最大 5 回) | 同じ間隔を模した試行(`sched=product`)で、失敗 151 回のうち 150 回が 1 回目、1 回が 2 回目で読めた。4 回とも失敗した例は 0。全体でも 1,357 回の失敗が 2 回以内のやり直しで読めた | 黙って古い履歴が返る場合の検出(いまの `readLatest` は、先頭の番号をコミットのイベントの番号と照らしていない。実測では 28,972 回で 0 回)。5 回で足りることの上限の保証は無い |
| 2 | 1 に加えて、`fileHistory` の先頭の `revisionNumber` を、`REVISION_COMMIT_REVISION.revisionNumber` と照らす | コミットのイベントに番号が含まれることは確かめた(全試行)。`probe.mjs` はこの照合を全読み出しで行い、不一致は 0 | 不一致が実際に起きる条件(起きた例が無い) |
| 3 | 書き込みの命令(`fileStage`・`revisionCommit`・`fileObliterate`)の `globals` に `storeKeepAlive: true` | 書き込みの命令だけに付けて 0 / 869(同時の基準 30 / 558)、全命令に付けて 0 / 621(基準 47 / 394)、3 プロセスの負荷で 0 / 1,795。読む命令だけに付けても効かない(14 / 697)。保管の速さは落ちなかった(同じ時間で基準より多く保管できた) | ほかのプロセスが同じ店を使う場合の待ち(説明では窓の間ロックされる)。窓の長さ(`storeKeepAliveSeconds`)の影響。`fileObliterate` に付けた場合。8 MiB。Linux |
| 4 | プロセスの環境変数 `LORE_STORE_RETAIN=1` | 0 / 509(基準 37 / 419)、3 プロセスの負荷で 0 / 1,629 | リリースノートの注意(以前のビルドとの共有)。複数のプロセス。SDK から設定する手段(プロセスで 1 度だけ読まれる) |
| 5 | コミットの後、読む前に `repositoryFlush` を呼ぶ | 0 / 372(基準 47 / 394)、3 プロセスの負荷で 0 / 1,737。保管の速さは基準と同程度(372 と 394) | なぜ効くのかの裏付け(`repositoryFlush` が前のフラッシュを待つ命令だから、と読めるが未確認)。`repositoryFlush` の直後の読み出しが同じ窓に入らないことの保証 |
| 6 | コミットの後に固定の時間だけ待ってから読む | 20 ms で 2 / 436、60 ms で 1 / 389(基準 38 / 444)。**0 にはならない** | 100 ms 以上 |
| 7 | 直後に読まない: 番号はコミットのイベントから取り、所在の hash は `fileHash`(コミットの前でも後でも同じ値)から、context は同じファイルの前の版の値を使う | 番号がイベントに含まれること、`fileHash` の hash が所在の hash と一致すること(331 / 331)、context が版の間で同じこと(2 つのリポジトリの各 2 版と S0-023 の 1 例)、コミットの直後の `fileHash` が失敗しないこと(0 / 329)を確かめた | **ファイルの最初の版の context を得る方法**(1 回は読み出しが要る)。大きさが 1 MiB と 300,000 バイト以外のときの hash の一致(断片化の境界をまたぐ大きさ、空のファイル)。context が変わる操作(消して作り直す、移動)。`fileObliterate` が、この組み立てた所在を受け付けること |
| 8 | 直後に読まない: 番号だけコミットのイベントから記録し、所在は、要るとき(全バージョンの削除)に `fileHistory` で全件を読む | `fileHistory` が全版の番号と所在を返すこと(`events.mjs`、S0-023)。番号がイベントに含まれること | 削除の時点の `fileHistory` も、直前が書き込みの命令なら同じ窓に入る(やり直しが要る)。台帳の形の変更(受入基準・データ形式に触れる) |
| 9 | 読むだけの命令のすべて(`fileWrite` での取り出し、検証)に、やり直しを入れる | `fileWrite`・`fileInfo`・`repositoryStatus`・`revisionInfo` も同じ形で失敗し、やり直しで読めることは確かめた(3.2)。`fileObliterate` の直後の、消していない版の取り出しも 2 / 209 で失敗した | 製品の中で、書き込みの命令の直後に読むだけの命令が来る箇所の洗い出し(`deleteAll` の直後の `read`、`save` の直後の `read` や `verify` など。コードは読んだが、実行して確かめてはいない) |

- 3・4・5 は「重なりを無くす」形、1・2・6・9 は「重なっても読めるまで待つ」形、7・8 は「直後の読み出し自体を無くす」形
- どの形でも、**保管された内容そのものが壊れた例は無かった**(3.3)

## 6. 後片付け

- 起動したプロセスはすべて終了している(コンテナは起動していない)
- WSL の `/tmp/lore-flake-linux`(Node 26.15.1 と SDK)は削除した
- Windows の一時フォルダに残っていた試行用のリポジトリ(`lore-flake-*`・`lore-flake4-*`、1,344 個)は削除した
- `E:/Github/` の下には何も書いていない。git の操作はしていない
- Lore のソースの展開(`lore-src-0.16.0/`、約 80 MB)は、最初に `lore-flake/` の隣へ置いてしまい、後で `lore-flake/` の中へ移した
