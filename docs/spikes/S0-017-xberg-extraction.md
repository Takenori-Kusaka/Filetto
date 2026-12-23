---
id: S0-017
stage: S0 探索
issue: "S0-016 の実測の候補 1(Xberg で S0-004 のコーパスを抽出し、同じ 15 問で測る)"
status: 実測済み(単一の試行。採点の方法は S0-004 と異なる)
verdict: Xberg 1.5.5 の抽出テキストで、S0-004 の 15 問のうち 14 問が正答、誤答 0、回答不能 1。回答不能は神エクセルの「項番と項目名の対応」。OCR 6 件は 19.8 秒。CP932 に無い漢字の混入は 3,860 字中 16 字で、置き換えの前(RapidOCR の既定で 13 字)と同じ種類が残る。位置の取得(S0-014)と外部通信の有無は確かめていない
date: 2026-12-23
---

# S0-017 Xberg で S0-004 のコーパスを抽出したときの RAG 適合性・字形・所要時間の実測

[S0-016](./S0-016-language-and-framework.md) が挙げた「次に実測で確かめる候補」の 1 件目です。取り込みの部品(Docling・ExStruct・RapidOCR。いずれも Python)を、Rust 製の文書抽出エンジン Xberg へ置き換えた場合に、[S0-004](./S0-004-rag-fitness.md) の評価セットで何問が正答になるかを測りました。

**本記録は事実だけを示します。どの構成を採るかの判断(G-3)は技術判断者が行います。推奨は書いていません。**

## 結論を先に

| # | 分かったこと | 根拠 |
| --- | --- | --- |
| 1 | 15 問のうち **正答 14・誤答 0・回答不能 1** | `S0-017-scripts/judge-output.json` |
| 2 | 回答不能の 1 問は R10(神エクセル `kochi-14.xlsx` の「項番 7 の審査項目名」)。項目名の文字列は抽出テキストに在るが、項番との対応が残らない | 下の「R10」 |
| 3 | 評価セットの鍵の文字列(`key`)は、15 問すべてで抽出テキスト(先頭 12,000 文字)に含まれた | `S0-017-scripts/summary.json` |
| 4 | OCR を通した 6 件(スキャン PDF 2・図表画像 4)の所要時間は合計 **19.8 秒**。テキスト層のある 6 件は合計 0.2 秒 | 同上 |
| 5 | OCR を通した 6 件で、CP932 に無い漢字は **3,860 字中 16 字**(8 字種)。テキスト層のある 6 件は 0 字 | `S0-017-scripts/glyph-audit.json` |
| 6 | `fig-kakei-02.png` は 540 文字を抽出し、R08 は正答。S0-004 は「全経路で 56 文字しか取れず、表題以上を答えられない」と記録している | 同上、[S0-004](./S0-004-rag-fitness.md) |

## 測り方

| 項目 | 内容 |
| --- | --- |
| 対象 | `docs/spikes/assets/corpus/` のうち、評価セット `docs/spikes/assets/s0-004/rag-queries.json` の 15 問が指す 12 ファイル |
| 抽出 | Xberg 1.5.5(PyPI の `xberg`。Python 3.12 のバインディングから呼んだ)。出力は `plain` |
| OCR | 裏方 `paddle-ocr`、言語 `ja`、PaddleOCR の設定の言語 `japan`(ほかは既定。モデルは `pp-ocrv6` の `mobile`)。スキャン PDF と画像は `force_ocr=True`、ほかは既定(`auto`) |
| 文脈 | S0-004 と同じく、抽出テキストの先頭 12,000 文字 |
| 回答 | サブエージェント(Claude Sonnet)3 体が 5 問ずつ。S0-004 の `rag_eval.py` の指示文(「与えられた context だけを根拠に…含まれていなければ『情報がない』とだけ答える」)をそのまま渡した。正解のファイルは渡していない |
| 採点 | 別のサブエージェント(Claude Sonnet)1 体。設問・正解・回答だけを渡し、`rag_eval.py` の採点の指示文で 正答 / 誤答 / 回答不能 の 3 値を付けさせた |
| 字形 | [S0-006](./S0-006-ocr-glyph.md) と同じ判定(CJK 統合漢字のうち CP932 へエンコードできない文字) |
| 環境 | Windows 11(AMD64)。GPU は使っていない。単一の試行 |

再現: 末尾の「抽出のスクリプト」を `extract.py` として保存し、`python extract.py <コーパス> <rag-queries.json> <出力先>` で実行する(`pip install xberg==1.5.5`)。

## S0-004・S0-006 の記録との並び

**同じ条件で測り比べたものではありません。** 右の列は、2026-08 の調査記録に書かれている値です。

| 観点 | Xberg(今回) | 調査記録の値(Python の構成) |
| --- | --- | --- |
| 15 問の判定 | 正答 14 / 誤答 0 / 回答不能 1 | 正答 15 / 誤答 0 / 回答不能 0(S0-004 の最終構成) |
| OCR 6 件の所要時間 | 19.8 秒 | 133.9 秒(S0-004 の RapidOCR の経路) |
| CP932 に無い漢字(OCR 6 件) | 16 字 / 漢字 3,860 字 | 13 字 / 全 8,181 文字(S0-006。RapidOCR の既定)。日本語用の認識モデル(`japan_PP-OCRv4_rec_mobile`)を指定した経路は 0 字 |
| `fig-kakei-02.png` の文字数 | 540 | 56(S0-004。全経路) |

比べるときの注意:

- **回答と採点の主体が違う。** S0-004 は API 経由の `claude-sonnet-4-6` が回答と採点を行った。今回はサブエージェント(モデルの世代が違う)が行った。同じ方法で Python の構成を測り直していない
- S0-006 の母数は全文字数、今回の母数は漢字の数で、割合は比べられない(件数は比べられる)
- 所要時間は、測った時期・機械の状態・モデルの読み込みの有無が揃っていない

## ファイルごとの結果

| ファイル | OCR | 抽出した文字数 | 秒 | CP932 に無い漢字 |
| --- | --- | --- | --- | --- |
| scan-kaminokawa-03.pdf | 強制 | 1,926 | 4.0 | 3(项・简) |
| scan-kochi-04.pdf | 強制 | 3,547 | 7.5 | 8(查・项・资・閱) |
| fig-digital-01.png | 強制 | 1,180 | 3.4 | 1(笺) |
| fig-digital-02.png | 強制 | 1,193 | 2.5 | 0 |
| fig-kakei-01.png | 強制 | 653 | 1.4 | 3(带) |
| fig-kakei-02.png | 強制 | 540 | 1.0 | 1(减) |
| kaminokawa-05.pdf | 自動 | 6,666 | 0.1 | 0 |
| kaminokawa-06.pdf | 自動 | 2,905 | 0.0 | 0 |
| inashiki-06.docx | 自動 | 1,202 | 0.0 | 0 |
| kochi-01.docx | 自動 | 416 | 0.0 | 0 |
| kochi-14.xlsx | 自動 | 53,822 | 0.1 | 0 |
| kakei-06.xlsx | 自動 | 19,879 | 0.0 | 0 |

`kaminokawa-05.pdf` と `kaminokawa-06.pdf` では、Xberg が処理の警告を 1 件ずつ出しました(「どのページにも判定に足りる量の文章が無く、字形から Unicode への対応の誤りの検査を判定できなかった」という内容)。抽出そのものは成功しています。

## モデルの取得

- OCR のモデルは、パッケージに同梱されていない(導入した環境に `.onnx` のファイルは無い)。初回の実行で、Hugging Face のキャッシュ(`~/.cache/huggingface/hub/models--xberg-io--paddleocr-onnx-models`)へ取得された。取得後の大きさは 60 MB で、中身は `v6/det/small/model.onnx`・`v6/rec/small/model.onnx`・`v6/rec/small/dict.txt`
- 導入した Python の環境は 161 MB(うち `_xberg.pyd` が 142 MB、`onnxruntime.dll` が 21 MB)
- 参考: 調査記録の Python の構成は、モデルのディスク使用量が約 1.04 GB(S0-004。埋め込みのモデル 471 MB を含む。今回は埋め込みを測っていない)

## R10(回答不能)

設問は「項番 7 の審査項目名は何ですか」、正解は「若年技術職員の継続的な育成及び確保」です。

- 正解の文字列は、抽出テキストの 6,375 文字目付近に在る(先頭 12,000 文字の中)
- `plain` の出力は、セルを空白で並べた行の形になる。項番の数字と項目名が同じ行に並ばず、回答役は「情報がない」と答えた
- `markdown` で出力し直すと、シート全体が 159,542 文字の表になる。正解の文字列の前後は空のセル(`|  |`)が数十個続き、項番の列との対応は読み取れなかった(回答はさせていない)
- S0-004 は、同じ設問で「純 Python / openpyxl の経路が『項番 47』と誤答した」こと、ExStruct の経路が正答したことを記録している

同じ神エクセルの R09(選択肢)と R11(列の交差の値)は正答でした。

### セルの格子を行ごとに並べ直した場合(追加の試行)

Xberg の結果は、シートごとにセルの格子(`tables[].cells`。`kochi-14.xlsx` の 1 枚目は 114 行 × 221 列)を持ちます。空でないセルだけを「行N: [列M] 値 | …」の形に並べ直した文脈(`kochi-14.xlsx` は 53,822 文字から 7,022 文字になる)で、神エクセルの 3 問を別の回答役に答え直させました。

| 設問 | 回答 | 3 値(起案したセッションが正解と照らした。採点役には掛けていない) |
| --- | --- | --- |
| R09 | 選択肢は「1.有」「2.無」です | 正答 |
| R10 | 情報がない | 回答不能 |
| R11 | 3883世帯です | 正答 |

R10 は変わりませんでした。並べ直した文脈では、見出しの行が「行10: [列76] 項 番 | [列86] 3」、該当の行が「行29: [列7] 若年技術職員の継続的な育成及び確保 | [列76] ４ | [列80] ７ | …」となります。項番の欄は 2 つのセル(４・７)に分かれており、設問の「項番 7」とそのままは一致しません。S0-004 は、この設問で「項番 47」と答えた経路を誤答と記録しています。

## 確かめていないこと

- **原文内の位置の取得の全体**([S0-014](./S0-014-position-mapping.md)。F-002 の基準 29〜34 と F-003 の基準 35〜39 に関わる)。見た範囲: `.xlsx` はシート名(`pages[].sheet_name`)とセルの格子の行・列の番号が取れる。スキャン PDF はページ番号(`pages[].page_number`)ごとの本文が取れる。既定の設定では、文字ごとの矩形(`ocr_elements`)と表の矩形(`tables[].bounding_box`)は空だった。設定で出せるか、`.docx`・`.pptx`・テキスト層のある PDF で何が取れるかは見ていない
- **モデルの取得より後の外部通信の有無**。通信を監視していない。分かっているのは下の「モデルの取得」の事実だけ
- **字形の混入を 0 にする設定**。S0-006 は RapidOCR で日本語用の認識モデルを指定して 0 件にした。Xberg で同じモデルを指定できるか、字形正規化(S0-006 の対応表)を後段に置けば足りるかは試していない
- **神エクセルの R10 を正答にする手段**。セルの格子を行ごとに並べ直すだけでは変わらなかった(上の追加の試行)。結合セルの範囲や、見出しの列との対応を使う並べ方は試していない。ExStruct が R10 を正答にした理由(出力の形)とも比べていない
- **評価セットの外の文書**。コーパスのうち 15 問が指さない 38 ファイル(旧 `.doc`・`.xls`・`.pptx` を含む)は抽出していない
- **Python 以外のバインディング**。Rust・Go・Node.js から呼んだときに同じ結果になるか、Go のバインディングが cgo を要するかは確かめていない
- **同じ採点の方法での Python の構成の測り直し**

## 関連

- [S0-016](./S0-016-language-and-framework.md) — 部品の調査と、実測の候補
- [S0-004](./S0-004-rag-fitness.md) — 評価セットと、Python の構成の測定
- [S0-006](./S0-006-ocr-glyph.md) — 字形の判定の方法と、RapidOCR の測定
- [S0-014](./S0-014-position-mapping.md) — 位置の取得
- `S0-017-scripts/` — 結果(`summary.json`・`glyph-audit.json`)と、採点の入力と出力(`judge-input.json`・`judge-output.json`)

## 抽出のスクリプト

PR の規則の検査が、文書の置き場の下の `.py` を製品のコードとして数えるため、ファイルとして置かずにここへ載せます。

```python
# S0-017 実測1: Xberg で S0-004 のコーパスを抽出し、評価セットの鍵の文字列が抽出テキストに在るかを確かめる
import json, pathlib, sys, time, traceback
import asyncio
import xberg
CORPUS = pathlib.Path(sys.argv[1]); QUERIES = pathlib.Path(sys.argv[2]); OUT = pathlib.Path(sys.argv[3]); OUT.mkdir(parents=True, exist_ok=True)
spec = json.loads(QUERIES.read_text(encoding='utf-8'))
docs = sorted({q['doc'] for q in spec['questions']})
ocr = xberg.OcrConfig(enabled=True, backend='paddle-ocr', language=['ja'], paddle_ocr_settings=xberg.PaddleOcrConfig(language='japan'))
rows = []
for d in docs:
    p = CORPUS / d
    force = d.startswith('scan-') or p.suffix.lower() in ('.png', '.jpg', '.jpeg')
    cfg = xberg.ExtractionConfig(use_cache=False, ocr=ocr, force_ocr=force, output_format='plain')
    t = time.time(); err = None; text = ''
    try:
        r = asyncio.run(xberg.extract(xberg.ExtractInput(kind="uri", uri=str(p)), cfg))
        if not rows: print("result attrs:", [a for a in dir(r) if not a.startswith("_")][:30], flush=True)
        docs_ = r.results or []
        text = '\n'.join((getattr(x, 'content', '') or '') for x in docs_)
        warn = [str(w)[:120] for x in docs_ for w in (getattr(x, 'processing_warnings', None) or [])] + [str(e)[:160] for e in (r.errors or [])]
        if warn: err = ' | '.join(warn)[:300]
    except Exception as e:
        err = f'{type(e).__name__}: {e}'[:300]
    sec = round(time.time() - t, 1)
    (OUT / (d + '.txt')).write_text(text, encoding='utf-8')
    rows.append({'doc': d, 'forced_ocr': force, 'chars': len(text), 'sec': sec, 'error': err})
    print(f"{d:<28} ocr={'force' if force else 'auto '} chars={len(text):<7} sec={sec:<6} {err or ''}", flush=True)
res = []
for q in spec['questions']:
    text = (OUT / (q['doc'] + '.txt')).read_text(encoding='utf-8')
    hit = [k for k in q.get('key', []) if k in text]
    res.append({'id': q['id'], 'doc': q['doc'], 'kind': q['kind'], 'key_hit': bool(hit), 'hit': hit, 'chars': len(text)})
(OUT / 'summary.json').write_text(json.dumps({'xberg': xberg.__version__, 'docs': rows, 'questions': res}, ensure_ascii=False, indent=1), encoding='utf-8')
print('\nkey の一致:', sum(r['key_hit'] for r in res), '/', len(res))
for r in res: print(r['id'], r['kind'], 'OK' if r['key_hit'] else 'NG', r['doc'])
```
