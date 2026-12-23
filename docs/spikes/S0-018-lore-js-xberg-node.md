---
id: S0-018
stage: S0 探索
issue: "S0-016 の実測の候補 3(Lore を Python 以外から呼ぶ)と、S0-017 の「Python 以外のバインディング」"
status: 実測済み(単一の試行。Windows・Node.js だけ)
verdict: Lore 0.16.0 を JavaScript の SDK からオフラインで呼び、リポジトリの作成・保存 2 回・履歴・過去の版の取り出しが成功した。Xberg 1.5.5 を Node.js のバインディングから呼んだ抽出結果は、Python から呼んだ結果(S0-017)と 12 ファイルすべてで一致した。Go・Rust と、Linux のコンテナでは測っていない
date: 2026-12-23
---

# S0-018 Lore と Xberg を Node.js から呼んだときの実測

[S0-016](./S0-016-language-and-framework.md) の実測の候補 3 と、[S0-017](./S0-017-xberg-extraction.md) が「確かめていない」とした「Python 以外のバインディング」のうち、Node.js の分です。

**本記録は事実だけを示します。どの構成を採るかの判断(G-3)は技術判断者が行います。推奨は書いていません。**

## 結論を先に

| # | 分かったこと | 根拠 |
| --- | --- | --- |
| 1 | Lore の JavaScript の SDK(`@lore-vcs/sdk` 0.16.0)から、`offline: true` の指定で、リポジトリの作成・保存 2 回・履歴の取得・過去の版の取り出しが成功した。全体で 318 ミリ秒。`.~loretemp` の残りは 0 件 | `S0-018-scripts/result-lore-js.json` |
| 2 | Xberg の Node.js のバインディング(`@xberg-io/xberg` 1.5.5)で S0-017 と同じ 12 ファイルを抽出し、Python のバインディングの出力と **12 / 12 が一致**した(改行コードを揃えて比べた) | `S0-018-scripts/result-xberg-node.json` |
| 3 | 旧実装(Python)が `lore-vcs` で使っていた操作(`repository_create`・`file_stage`・`revision_commit`・`file_history`・`file_write`)は、JavaScript の SDK に同じ名前の関数(`repositoryCreate` など)がある | 末尾のスクリプト |

## Lore(JavaScript の SDK)

| 操作 | 結果 | ミリ秒 |
| --- | --- | --- |
| repositoryCreate | 成功 | 66 |
| save v1 | 成功 | 80 |
| save v2 | 成功 | 86 |
| fileHistory | 成功 | 52 |
| fileWrite(最初の版) | 成功 | 34 |

- 導入: `npm install @lore-vcs/sdk@0.16.0`。Windows 用の任意依存 `@lore-vcs/sdk-amd64-unknown-windows`(57 MB。`lorelib-amd64-unknown-windows.dll` を含む)と `koffi`(28 MB)が入る。`koffi` の導入時のスクリプトは npm が実行を止めたが、同梱のビルド済みの部品で動いた
- 2 回目の保存の後、履歴は新しい順に 2 件(リビジョン番号 2・1)返った。番号 1 を指定した取り出しは、1 回目に保存した内容(`first 版1`)を返した
- [S0-005](./S0-005-lore.md) は同じ SDK の 0.8.6 で 4 操作を実測している。今回は 0.16.0 で、版の削除は試していない

## Xberg(Node.js のバインディング)

| ファイル | OCR | Node.js の文字数 | Python の文字数 | 比較 | 秒 |
| --- | --- | --- | --- | --- | --- |
| fig-digital-01.png | 強制 | 1180 | 1180 | 一致 | 3.5 |
| fig-digital-02.png | 強制 | 1193 | 1193 | 一致 | 2.5 |
| fig-kakei-01.png | 強制 | 653 | 653 | 一致 | 1.4 |
| fig-kakei-02.png | 強制 | 540 | 540 | 一致 | 1.0 |
| inashiki-06.docx | 自動 | 1202 | 1202 | 一致 | 0.0 |
| kakei-06.xlsx | 自動 | 19879 | 19879 | 一致 | 0.0 |
| kaminokawa-05.pdf | 自動 | 6666 | 6666 | 一致 | 0.0 |
| kaminokawa-06.pdf | 自動 | 2905 | 2905 | 一致 | 0.0 |
| kochi-01.docx | 自動 | 416 | 416 | 一致 | 0.0 |
| kochi-14.xlsx | 自動 | 53822 | 53822 | 一致 | 0.1 |
| scan-kaminokawa-03.pdf | 強制 | 1926 | 1926 | 一致 | 3.9 |
| scan-kochi-04.pdf | 強制 | 3547 | 3547 | 一致 | 7.4 |

- 合計 20.0 秒(うち OCR を通した 6 件が 19.8 秒)。OCR のモデルは S0-017 の実行で取得済みのものを使った
- 設定は S0-017 と同じ(裏方 `paddle-ocr`、言語 `ja`、PaddleOCR の言語 `japan`、スキャン PDF と画像は OCR を強制)
- 最初の比較は 12 件とも不一致と出た。原因は、S0-017 の Python のスクリプトが Windows でファイルを書いたときに改行が CRLF になっていたことで、抽出の差ではなかった。改行を揃えて比べ直した

## 確かめていないこと

- **Go**。この試行の機械の Go は 32 ビット版(`windows/386`)で、64 ビットの `liblore` を読めないため試していない。Xberg の Go のバインディングが cgo を要するかも未確認
- **Rust**。Lore に独立した Rust の SDK は無い(S0-016)。本体を git の依存として組み込む形、または C API を呼ぶ形は試していない
- **Linux のコンテナ**。配布の形(`docker compose`)での動作、glibc 2.39 以上の要求(S0-015・S0-016)、イメージの大きさは測っていない
- **Lore の版の削除**、保管領域の検証、`loreserver` へつなぐ形、複数のプロセスから同じ保管を使う形
- **Python の SDK が作った保管を、JavaScript の SDK で開けるか**(逆も)
- Node.js 以外の実行環境(Bun・Deno)と、単一の実行ファイルへまとめる形

## 関連

- [S0-016](./S0-016-language-and-framework.md) — 部品の調査と、実測の候補
- [S0-017](./S0-017-xberg-extraction.md) — Xberg(Python のバインディング)での抽出と RAG 適合性
- [S0-005](./S0-005-lore.md) — Lore の採用可否(0.8.6 での実測)
- `S0-018-scripts/` — 結果の JSON 2 件

## スクリプト

PR の規則の検査が、文書の置き場の下のコードを製品のコードとして数えるため、ファイルとして置かずにここへ載せます。

### Lore(`probe.mjs`)

```javascript
// S0-018: Lore 0.16.0 を JavaScript SDK(@lore-vcs/sdk)からオフラインで呼び、保存・履歴・取り出しを行う
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { lore } from '@lore-vcs/sdk';
import { LoreEventTag } from '@lore-vcs/sdk/types/enums';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-js-'));
const globals = { repositoryPath: root, offline: true };
const tagName = (t) => Object.keys(LoreEventTag).find((k) => LoreEventTag[k] === t) ?? String(t);
const run = async (call) => { const ev = []; await call.callback((e) => { ev.push([tagName(e.tag), JSON.parse(JSON.stringify(e.data ?? null, (k, v) => typeof v === 'bigint' ? v.toString() : v))]); }).waitAsync(); return ev; };
const t0 = Date.now(); const out = { root, steps: [] };
const step = async (name, f) => { const s = Date.now(); try { const r = await f(); out.steps.push({ name, ok: true, ms: Date.now() - s, result: r }); return r; } catch (e) { out.steps.push({ name, ok: false, ms: Date.now() - s, error: String(e?.message ?? e).slice(0, 300) }); throw e; } };
try {
  await step('repositoryCreate', async () => (await run(lore.repositoryCreate(globals, { repositoryUrl: 'filetto' }))).map((e) => e[0]));
  const save = async (rel, content) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content);
    await run(lore.fileStage(globals, { paths: [p] })); const ev = await run(lore.revisionCommit(globals, { message: rel }));
    const rev = ev.find((e) => e[0] === 'REVISION_COMMIT_REVISION'); return { tags: [...new Set(ev.map((e) => e[0]))], revision: rev?.[1] }; };
  const v1 = await step('save v1', () => save('docs/a.txt', 'first 版1\n'));
  const v2 = await step('save v2', () => save('docs/a.txt', 'second 版2\n'));
  const hist = await step('fileHistory', async () => (await run(lore.fileHistory(globals, { path: path.join(root, 'docs/a.txt') }))).filter((e) => e[0] === 'FILE_HISTORY').map((e) => e[1]));
  const num = (x) => String(x?.revisionNumber ?? x?.revision_number ?? '');
  const first = hist.map(num).filter(Boolean).sort((a, b) => Number(a) - Number(b))[0];
  await step('fileWrite(最初の版)', async () => { const o = path.join(os.tmpdir(), `lore-js-out-${Date.now()}`); await run(lore.fileWrite(globals, { path: path.join(root, 'docs/a.txt'), revision: first, output: o })); return { revision: first, content: fs.readFileSync(o, 'utf8') }; });
} catch { /* 記録済み */ }
out.totalMs = Date.now() - t0; out.loretemp = fs.readdirSync(root, { recursive: true }).filter((f) => String(f).includes('.~loretemp')).length;
console.log(JSON.stringify(out, null, 1));
```

### Xberg(`xberg-node.mjs`。引数はコーパスのフォルダと、S0-017 の出力のフォルダ)

```javascript
// S0-018: Xberg を Node.js のバインディングから呼び、Python のバインディングの出力(S0-017)と一致するかを確かめる
import fs from 'node:fs'; import path from 'node:path';
import * as x from '@xberg-io/xberg';
const [corpus, pyOut] = process.argv.slice(2);
const docs = fs.readdirSync(pyOut).filter((f) => f.endsWith('.txt')).map((f) => f.slice(0, -4));
const rows = [];
for (const d of docs) {
  const p = path.join(corpus, d); const force = d.startsWith('scan-') || /\.(png|jpe?g)$/i.test(d);
  const cfg = { ...x.extractionConfigDefault(), useCache: false, forceOcr: force, outputFormat: 'plain',
    ocr: { enabled: true, backend: 'paddle-ocr', language: ['ja'], paddleOcrSettings: { language: 'japan' } } };
  const s = Date.now(); let text = '', err = null;
  try { const r = await x.extract(x.extractInputFromUri(p), cfg); text = (r.results ?? []).map((e) => e.content ?? '').join('\n'); }
  catch (e) { err = String(e?.message ?? e).slice(0, 200); }
  const py = fs.readFileSync(path.join(pyOut, d + '.txt'), 'utf8').replace(/\r\n/g, '\n'); // Python が Windows で書いたファイルは改行が CRLF になっている
  rows.push({ doc: d, ocr: force, chars: text.length, pyChars: py.length, same: text === py, sec: (Date.now() - s) / 1000, err });
  console.log(d.padEnd(28), force ? 'ocr ' : 'text', 'node', String(text.length).padEnd(7), 'py', String(py.length).padEnd(7), text === py ? '一致' : '不一致', err ?? '');
}
fs.writeFileSync('result-xberg-node.json', JSON.stringify(rows, null, 1));
console.log('一致', rows.filter((r) => r.same).length, '/', rows.length);
```
