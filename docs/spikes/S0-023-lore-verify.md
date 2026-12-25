---
id: S0-023
stage: S0 探索
issue: "ADR-0004 の「この決定で解決しないこと」の Lore の版の削除と保管領域の検証(F-001 の基準 20・21)"
status: 実測済み(単一の試行。Windows の Node.js、JavaScript の SDK、オフラインの指定だけ)
verdict: Lore 0.16.0 の JavaScript の SDK(オフライン)では、保管の実体の一部を 0 で上書きしても、保管領域の検証(repositoryVerifyState)は成功を返し、過去の版の取り出しはエラーを出さずに、保存したときと違う内容を返した。.~loretemp は、壊していない・一部を上書きした・実体を消した、の 3 つの場面のどれでも残らなかった。版の削除(fileObliterate)は、版ごとの内容の所在を指定すれば消せる(2026-12-25 の追記で訂正。最初の試行は、消えていない版だけを読んで「消えていない」と誤って結論した)
date: 2026-12-24
---

# S0-023 Lore の保管領域の検証・破損時の挙動・版の削除の実測(JavaScript の SDK、オフライン)

[ADR-0004](../../context/decisions/0004-implementation-language-typescript.md) が「この決定で解決しないこと」に挙げた、Lore の版の削除と保管領域の検証に対する実測です。F-001 の受入基準 20(保管領域の定期検証で破損を検出した場合に、破損した版の識別子を記録する)と基準 21(`.~loretemp` が残っている場合に削除する)は、[S0-005](./S0-005-lore.md) が Lore 0.8.6 と `loreserver` の組で見た挙動に基づいています。ADR-0004 の決定 3 は、0.16.0 の JavaScript の SDK をオフラインの指定で使う形です。この形で同じ挙動になるかを確かめました。

**本記録は事実だけを示します。受入基準をどう改めるかの判断(G-4)は価値責任者が行います。推奨は書いていません。**

## 結論を先に

| # | 分かったこと |
| --- | --- |
| 1 | 壊していない保管領域では、`repositoryVerifyState` が成功し(456 ミリ秒)、`repositoryGc` も成功した(301 ミリ秒) |
| 2 | **保管の実体(`.lore/immutable/index/<2 桁>/pack/` の下のファイル)80 件の、それぞれ中ほどの 4,096 バイトを 0 で上書きした後も、`repositoryVerifyState` は成功を返した**。壊れていることを示すイベントは無かった |
| 3 | **同じ状態で過去の版を取り出すと(`fileWrite`)、呼び出しは成功し、ファイルが書き出された。書き出された内容は、保存したときの内容と一致しなかった**。エラーも、壊れていることを示すイベントも無かった |
| 4 | 保管の実体(`pack` の下のファイル 256 件)をすべて消すと、`repositoryVerifyState` は失敗した(`Lore error 79: Not found`)。過去の版の取り出しも失敗した(`Lore error 88: revision not found: 3`) |
| 5 | **`.~loretemp` は、上の 3 つの場面のどれでも、保管領域の下にも取り出し先のフォルダにも残らなかった**(0 件)。S0-005 が 0.8.6 と `loreserver` の組で見た 8.9 MB の残りは、この形では出なかった |
| 6 | `fileObliterate`(パスを指定)は成功を返し、作業用のファイルが消えた。その後の `revisionCommit` は失敗した(`Lore error -1: Staged state has stale parent`)。履歴の件数は 2 のまま変わらず、最初の版(リビジョン 1)の取り出しは成功して元の内容を返した。**この呼び方では、版は消えていない**(**訂正**: 消えていなかったのは最初の版だけ。最新の版の内容は消えていた。下の「追記(2026-12-25)」) |

## 手順と結果

Lore の JavaScript の SDK(`@lore-vcs/sdk` 0.16.0)を、Windows 11 の Node.js v26.13.0 から、`offline: true` の指定で呼びました。保存の手順は [S0-018](./S0-018-lore-js-xberg-node.md) と同じです(`fileStage` の後に `revisionCommit`)。

保存したもの: 文字のファイル(`a.txt`)を 2 回、乱数 4 MiB のファイル(`big.bin`)を 2 回。保管領域は次の形になりました。

| 置き場 | ファイルの数 | バイト |
| --- | --- | --- |
| `.lore/immutable/index/` | 354 | 8,416,342 |
| `.lore/mutable/index/` | 24 | 1,224 |
| そのほか(`config.toml`・`id`・`lock`・`records/` など) | 13 | 331 |

| 場面 | 操作 | 結果 |
| --- | --- | --- |
| 壊していない | `repositoryVerifyState` | 成功。イベントは `REPOSITORY_VERIFY_STATE_BEGIN`・`REPOSITORY_VERIFY_STATE_END`・`COMPLETE`・`END` が 1 件ずつ |
| 壊していない | `repositoryGc` | 成功 |
| 一部を 0 で上書き(`pack` の下の、8,192 バイトを超えるファイル 80 件、合計 8,389,879 バイト。それぞれ中ほどの 4,096 バイト) | `repositoryVerifyState` | **成功**。イベントは壊していないときと同じ 4 件 |
| 同上 | `fileWrite`(`big.bin` の最初の版) | **成功**。ファイルが書き出され、内容は保存したときの乱数と**一致しない** |
| 実体を消す(`pack` の下の 256 件すべて) | `repositoryVerifyState` | 失敗。`Lore error 79: Not found`(`Failed to deserialize repository state`) |
| 同上 | `fileWrite`(`big.bin` の最初の版) | 失敗。`Lore error 88: revision not found: 3` |
| 別のリポジトリ(`a.txt` を 2 回、`b.txt` を 1 回保存) | `fileObliterate`(`a.txt` のパス) | 成功。イベントは `FILE_OBLITERATE`・`FILE_STAGE_FILE` が 1 件ずつ。作業用の `a.txt` は消えた |
| 同上 | `revisionCommit` | 失敗。`Lore error -1: Staged state has stale parent` |
| 同上 | `fileHistory`(`a.txt`) | 2 件(変わらない) |
| 同上 | `fileWrite`(`a.txt` のリビジョン 1) | 成功。内容は 1 回目に保存した `first` |

- 最初の試行は、壊す対象を「1 MiB を超えるファイル」としたため、対象が 0 件だった(保管の実体は 256 の置き場へ分かれ、1 件が 40 万バイト以下)。上の表は、対象を `pack` の下のファイルへ直した 2 回目
- 壊していない状態では、同じ手順で取り出した最初の版の内容が、保存したときの乱数と一致することを 1 回目の試行で確かめた

## F-001 の受入基準との関係(事実だけ)

- **基準 20**: Lore の `repositoryVerifyState` は、この試行の壊し方を検出しなかった。破損した版を見つけるには、Lore の検証の結果に頼らない手段が要る(例: 保存のときに内容のハッシュを Filetto の側で記録し、取り出した内容と照らす)。この手段は実装していない
- **基準 16**(過去の版の取得): 壊れた保管領域から、エラーなしに、保存したときと違う内容が返る場面があった。受入基準に、この場面の定めは無い
- **基準 21**: `.~loretemp` は、この形では 1 件も出なかった。出る条件があるかは分かっていない
- **基準 7**(保持期間の経過後の完全な削除): 版を Lore から消す呼び方は、最初の試行では見つかっていなかったが、追記の試行で見つかった(版ごとの所在を指定する)。ゴミ箱の実体(Filetto が持つファイル)の削除とは別の話で、版の履歴に残る内容を消せるかの問題

## 追記(2026-12-25): 版の削除のやり直し

最初の試行の結論 6 は誤りでした。`fileObliterate` の後に読んで確かめたのが最初の版(リビジョン 1)だけで、最新の版(リビジョン 2)を読んでいませんでした。やり直した結果は次のとおりです(Windows の Node.js、同じ SDK、単一の試行)。

| 操作 | 結果 |
| --- | --- |
| `a.txt` を 2 回保存し、`fileInfo`(リビジョンを指定)で各版の `hash` と `context` を読む | 2 つの版で `hash` は異なり、`context` は同じ |
| `fileObliterate`(パスを指定) | 成功。イベントの `address` は**最新の版**(リビジョン 2)の `hash` と `context`。`numFragments` 1・`numPayloads` 1 |
| その後の取り出し | リビジョン 2 は失敗(`Lore error 80: Address not found`)。リビジョン 1 は成功し、元の内容を返す |
| `fileObliterate`(`address` に `<hash>-<context>` の形でリビジョン 1 の所在を指定) | 成功。`numFragments` 1・`numPayloads` 1 |
| その後の取り出し | リビジョン 1・2 とも失敗(`Address not found`)。`repositoryGc` の後も同じ |
| 別のファイル(`b.txt`)の取り出し | 成功。内容は元のまま |
| `fileHistory`(`a.txt`) | 2 件のまま(履歴の行は残る。内容だけが消える) |

- `address` の書き方は、`<hash>` だけでは「Address not found」(`context` が 0 で補われる)、`<hash>:<context>` と `<context>:<hash>` は「invalid address」で、`<hash>-<context>` が通った
- F-001 の前提5(指定したファイルの保管済みのすべてのバージョンを消す手段がある)は、この試行では成り立った。F-001 Task-1 の実装(PR #23)は、保存のたびに所在を台帳へ記録し、全バージョンの削除で所在ごとに `fileObliterate` を呼ぶ。テスト `F-001/AC-7` が、片方のファイルだけが消え、開き直した後も同じであることを確かめている
- 確かめていないこと: 消した内容が保管の実体(`pack` のファイル)から物理的に無くなったか(取り出せなくなったことだけを見た)。同じ内容を持つ別のファイルへの影響(`context` がファイルごとに違うかは 1 例だけ)

## 確かめていないこと

- **断片ごとの検証**(`repositoryVerifyFragment`)。断片のアドレスを引数に取る。呼んでいない
- **`repositoryVerifyState` の `heal` の指定**と、パスを指定した検証
- **上書きの位置と大きさを変えた場合**(先頭、索引のファイル、1 バイトだけ)。壊し方は 1 通り
- **Linux のコンテナ**、CLI、`loreserver` へつなぐ形
- **内容のハッシュを照らす手段の費用**(版ごとに全体を読み出す時間)

## 関連

- [S0-005](./S0-005-lore.md) — Lore の採用可否(0.8.6。保管領域を壊したときの挙動)
- [S0-018](./S0-018-lore-js-xberg-node.md) — Lore を JavaScript の SDK から呼ぶ
- [S0-022](./S0-022-lore-cli.md) — Lore を CLI から呼ぶ
- `S0-023-scripts/result.json` — 結果(2 回目の試行)

## 再現の手順

PR の規則の検査が、文書の置き場の下のコードを製品のコードとして数えるため、ファイルとして置かずにここへ載せます。

```javascript
// S0-023: Lore 0.16.0 の JavaScript SDK(offline)で、保管領域の検証・破損時の挙動・.~loretemp・版の削除を確かめる
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
import { lore } from '@lore-vcs/sdk';
import { LoreEventTag } from '@lore-vcs/sdk/types/enums';
const tagName = (t) => Object.keys(LoreEventTag).find((k) => LoreEventTag[k] === t) ?? String(t);
const run = async (call) => { const ev = []; await call.callback((e) => { ev.push([tagName(e.tag), JSON.parse(JSON.stringify(e.data ?? null, (k, v) => typeof v === 'bigint' ? v.toString() : v))]); }).waitAsync(); return ev; };
const walk = (d) => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => { const p = path.join(e.parentPath ?? e.path, e.name); return { rel: path.relative(d, p).replaceAll('\\', '/'), size: fs.statSync(p).size }; });
const temps = (...dirs) => dirs.flatMap((d) => fs.existsSync(d) ? walk(d).filter((f) => f.rel.includes('.~loretemp')).map((f) => `${path.basename(d)}/${f.rel}(${f.size})`) : []);
const out = { sdk: '0.16.0', node: process.version, platform: process.platform, cases: {} };
const mk = async (name) => { const root = fs.mkdtempSync(path.join(os.tmpdir(), `lore23-${name}-`)); const g = { repositoryPath: root, offline: true }; await run(lore.repositoryCreate(g, { repositoryUrl: 'filetto' })); return { root, g }; };
const save = async ({ root, g }, rel, content) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); await run(lore.fileStage(g, { paths: [p] })); const ev = await run(lore.revisionCommit(g, { message: rel })); return ev.find((e) => e[0] === 'REVISION_COMMIT_REVISION')?.[1]; };
const attempt = async (f) => { const s = Date.now(); try { const r = await f(); return { ok: true, ms: Date.now() - s, result: r }; } catch (e) { return { ok: false, ms: Date.now() - s, error: String(e?.message ?? e).slice(0, 400) }; } };
const summarize = (ev) => { const c = {}; for (const [t] of ev) c[t] = (c[t] ?? 0) + 1; return { counts: c, sample: ev.filter((e) => /VERIFY|ERROR|FAIL|CORRUPT|MISMATCH/i.test(e[0])).slice(0, 8) }; };
const hist = async (r, rel) => (await run(lore.fileHistory(r.g, { path: path.join(r.root, rel) }))).filter((e) => e[0] === 'FILE_HISTORY').map((e) => e[1]);
const num = (x) => String(x?.revisionNumber ?? x?.revision_number ?? '');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lore23-out-'));

// ケース1: 壊していない保管領域の検証
{ const r = await mk('clean'); await save(r, 'a.txt', 'first\n'); await save(r, 'a.txt', 'second\n'); const big1 = crypto.randomBytes(4 * 1024 * 1024); await save(r, 'big.bin', big1); await save(r, 'big.bin', crypto.randomBytes(4 * 1024 * 1024));
  const c = out.cases.clean = { root: r.root };
  { const fl = walk(r.root).filter((f) => !['a.txt', 'big.bin'].includes(f.rel)); const by = {}; for (const f of fl) { const k = f.rel.split('/').slice(0, 3).join('/'); by[k] = by[k] ?? { files: 0, bytes: 0 }; by[k].files++; by[k].bytes += f.size; } c.store = by; }
  c.verifyState = await attempt(async () => summarize(await run(lore.repositoryVerifyState(r.g, {}))));
  c.gc = await attempt(async () => summarize(await run(lore.repositoryGc(r.g, {}))));
  c.temps = temps(r.root, outDir);
  // ケース2: 保管の実体を壊す(最も大きいファイルの中ほど 4096 バイトを 0 で上書き)
  const h = await hist(r, 'big.bin'); const first = h.map(num).filter(Boolean).sort((a, b) => Number(a) - Number(b))[0];
  const store = walk(r.root).filter((f) => !['a.txt', 'big.bin'].includes(f.rel)).sort((a, b) => b.size - a.size);
  const d = out.cases.corrupt = { history: h.length, firstRevision: first, targets: [] };
  for (const t of store.filter((f) => f.rel.includes('/pack/') && f.size > 8192)) { const p = path.join(r.root, t.rel); const fd = fs.openSync(p, 'r+'); fs.writeSync(fd, Buffer.alloc(4096), 0, 4096, Math.floor(t.size / 2)); fs.closeSync(fd); d.targets.push(t); } d.targetCount = d.targets.length; d.targetBytes = d.targets.reduce((a, t) => a + t.size, 0); d.targets = d.targets.slice(0, 3);
  d.verifyState = await attempt(async () => summarize(await run(lore.repositoryVerifyState(r.g, {}))));
  const o1 = path.join(outDir, 'big-first.bin');
  d.fileWriteFirst = await attempt(async () => { const ev = await run(lore.fileWrite(r.g, { path: path.join(r.root, 'big.bin'), revision: first, output: o1 })); return { ...summarize(ev), exists: fs.existsSync(o1), same: fs.existsSync(o1) && Buffer.compare(fs.readFileSync(o1), big1) === 0 }; });
  d.temps = temps(r.root, outDir); d.outDir = fs.readdirSync(outDir);
  // ケース3: 保管の実体を消す
  const e = out.cases.deleted = { targets: [] };
  const packs = walk(r.root).filter((f) => f.rel.includes('/pack/')); for (const t of packs) fs.rmSync(path.join(r.root, t.rel)); e.targetCount = packs.length;
  e.verifyState = await attempt(async () => summarize(await run(lore.repositoryVerifyState(r.g, {}))));
  const o2 = path.join(outDir, 'big-first-2.bin');
  e.fileWriteFirst = await attempt(async () => { const ev = await run(lore.fileWrite(r.g, { path: path.join(r.root, 'big.bin'), revision: first, output: o2 })); return { ...summarize(ev), exists: fs.existsSync(o2) }; });
  e.temps = temps(r.root, outDir); e.outDir = fs.readdirSync(outDir); }

// ケース4: 版の削除(fileObliterate)
{ const r = await mk('obl'); await save(r, 'a.txt', 'first\n'); await save(r, 'a.txt', 'second\n'); await save(r, 'b.txt', 'keep\n');
  const c = out.cases.obliterate = {}; c.before = (await hist(r, 'a.txt')).length;
  c.obliterate = await attempt(async () => summarize(await run(lore.fileObliterate(r.g, { path: path.join(r.root, 'a.txt') }))));
  c.commitAfter = await attempt(async () => summarize(await run(lore.revisionCommit(r.g, { message: 'obliterate a.txt' })))); c.gc = await attempt(async () => summarize(await run(lore.repositoryGc(r.g, {})))); c.historyAfter = await attempt(async () => (await hist(r, 'a.txt')).length);
  c.workingFileExists = fs.existsSync(path.join(r.root, 'a.txt'));
  const o = path.join(outDir, 'a-first.txt');
  c.fileWriteAfter = await attempt(async () => { await run(lore.fileWrite(r.g, { path: path.join(r.root, 'a.txt'), revision: '1', output: o })); return { exists: fs.existsSync(o), content: fs.existsSync(o) ? fs.readFileSync(o, 'utf8') : null }; });
  c.otherFileHistory = await attempt(async () => (await hist(r, 'b.txt')).length);
  c.verifyState = await attempt(async () => summarize(await run(lore.repositoryVerifyState(r.g, {})))); }
console.log(JSON.stringify(out, null, 1));
```

### 追記の試行(`probe24.mjs`)

```javascript
// 前提5 の確認: Lore 0.16.0 の JavaScript SDK(offline)で、ファイルのすべての版の内容を消せるか
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { lore } from '@lore-vcs/sdk';
import { LoreEventTag } from '@lore-vcs/sdk/types/enums';
const tagName = (t) => Object.keys(LoreEventTag).find((k) => LoreEventTag[k] === t) ?? String(t);
const run = async (call) => { const ev = []; await call.callback((e) => { ev.push([tagName(e.tag), JSON.parse(JSON.stringify(e.data ?? null, (k, v) => typeof v === 'bigint' ? v.toString() : v))]); }).waitAsync(); return ev; };
const attempt = async (f) => { try { return { ok: true, result: await f() }; } catch (e) { return { ok: false, error: String(e?.message ?? e).split('\n')[0].slice(0, 200) }; } };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lore24-')); const g = { repositoryPath: root, offline: true };
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lore24-out-'));
await run(lore.repositoryCreate(g, { repositoryUrl: 'filetto' }));
const save = async (rel, content) => { const p = path.join(root, rel); fs.writeFileSync(p, content); await run(lore.fileStage(g, { paths: [p] })); return (await run(lore.revisionCommit(g, { message: rel }))).find((e) => e[0] === 'REVISION_COMMIT_REVISION')?.[1]; };
const A = path.join(root, 'a.txt');
await save('a.txt', 'first-content-AAAA\n'); await save('a.txt', 'second-content-BBBB\n'); await save('b.txt', 'keep\n');
const out = {};
const info = async (rev) => (await run(lore.fileInfo(g, { paths: [A], revision: rev }))).filter((e) => e[0] === 'FILE_INFO').map((e) => ({ hash: e[1].hash, context: e[1].context }));
out.info1 = await attempt(() => info('1')); out.info2 = await attempt(() => info('2'));
const read = async (rev, name) => attempt(async () => { const o = path.join(outDir, name); await run(lore.fileWrite(g, { path: A, revision: rev, output: o })); return fs.readFileSync(o, 'utf8'); });
out.before = { r1: await read('1', 'b1'), r2: await read('2', 'b2') };
// 1) パス指定の obliterate(現在の版)
out.oblPath = await attempt(async () => (await run(lore.fileObliterate(g, { path: A }))).filter((e) => e[0] === 'FILE_OBLITERATE').map((e) => e[1]));
out.afterPath = { r1: await read('1', 'p1'), r2: await read('2', 'p2') };
// 2) 版1 の内容をアドレス指定で obliterate(アドレスの書き方を試す)
const i1 = out.info1.result?.[0];
const eventAddr = out.oblPath.result?.[0]?.address;
out.eventAddr = eventAddr;
const candidates = i1 ? [`${i1.hash}`, `${i1.hash}:${i1.context}`, `${i1.context}:${i1.hash}`, `${i1.hash}-${i1.context}`, `${i1.hash}@${i1.context}`] : [];
out.oblAddr = [];
for (const c of candidates) { const r = await attempt(async () => (await run(lore.fileObliterate(g, { address: c }))).filter((e) => e[0] === 'FILE_OBLITERATE').map((e) => e[1])); out.oblAddr.push({ form: c.replace(i1.hash, '<hash>').replace(i1.context, '<context>'), ...r }); if (r.ok && r.result?.[0]?.numFragments) break; }
out.afterAddr = { r1: await read('1', 'a1'), r2: await read('2', 'a2') };
out.history = await attempt(async () => (await run(lore.fileHistory(g, { path: A }))).filter((e) => e[0] === 'FILE_HISTORY').length);
out.gc = await attempt(async () => (await run(lore.repositoryGc(g, {}))).map((e) => e[0]));
out.afterGc = { r1: await read('1', 'g1'), r2: await read('2', 'g2') };
out.other = await attempt(async () => { const o = path.join(outDir, 'bk'); await run(lore.fileWrite(g, { path: path.join(root, 'b.txt'), revision: '3', output: o })); return fs.readFileSync(o, 'utf8'); });
out.status = await attempt(async () => (await run(lore.repositoryStatus(g, {}))).map((e) => e[0]));
// 保管の実体に平文が残っているか
const grep = (needle) => fs.readdirSync(path.join(root, '.lore'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).some((e) => fs.readFileSync(path.join(e.parentPath ?? e.path, e.name)).includes(needle));
out.plaintextLeft = { first: grep('first-content-AAAA'), second: grep('second-content-BBBB') };
console.log(JSON.stringify(out, null, 1));
```
