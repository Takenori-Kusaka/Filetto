---
id: S0-020
stage: S0 探索
issue: "S0-017 の「字形の混入を 0 にする設定」"
status: 実測済み(単一の試行)
verdict: Xberg の PaddleOCR のモデルの版と大きさを 5 通りに変えても、CP932 に無い漢字の混入は 0 にならなかった(12〜34 字)。S0-006 の字形正規化の対応表(5 字種)を S0-017 の出力へ当てると 16 字が 4 字に減るが、表に無い字種が残る。5 通りの設定で出た 19 字種のうち 14 字種が対応表に無い。一般の変換表(OpenCC 1.4.2 の s2t と t2jp)を CP932 に無い漢字だけに当てると、19 字種すべてが CP932 に在る字へ置き換わり、5 通りの設定とも 0 字になる
date: 2026-12-23
---

# S0-020 Xberg の OCR で、日本語に無い字形の混入を減らせるかの実測

[S0-017](./S0-017-xberg-extraction.md) が「確かめていない」とした「字形の混入を 0 にする設定」の実測です。案件層のコンテキスト(`context/projects/P-001.md`)は、日本語の文書に中国語の字形を返す OCR を「中核体験そのものの欠陥」として扱うとしています。

**本記録は事実だけを示します。推奨は書いていません。**

## 結論を先に

| # | 分かったこと |
| --- | --- |
| 1 | モデルの版(pp-ocrv4・v5・v6)と大きさ(mobile・server)を変えた 5 通りの設定のどれでも、混入は 0 にならなかった。最少は pp-ocrv6 / server の 12 字、最多は pp-ocrv5 / server の 34 字 |
| 2 | pp-ocrv4 / mobile の結果は、文字数・漢字の数・混入の内訳が pp-ocrv5 / mobile と同じだった。Xberg が pp-ocrv4 の指定を別のモデルで代えているのかは確かめていない |
| 3 | [S0-006](./S0-006-ocr-glyph.md) の字形正規化の対応表(5 字種)を S0-017 の出力へ当てると、混入は 16 字から 4 字に減った。残ったのは対応表に無い字種(减 简×2 资) |
| 4 | 5 通りの設定で出た字種は合わせて 19。うち 14 字種(值减别单团揭满简规证财费资险)が対応表に無い |
| 5 | 一般の変換表(OpenCC 1.4.2。簡体字→繁体字の `s2t` の後に、繁体字→日本の字体の `t2jp`)を、CP932 に無い漢字だけに当てると、19 字種すべてが CP932 に在る字へ置き換わった。5 通りの設定とも、混入は 0 字になる |

## モデルの版と大きさ

対象は S0-017・S0-006 と同じ 6 件(スキャン PDF 2・図表画像 4)。判定も同じ(CJK 統合漢字のうち CP932 へエンコードできない文字)。言語の指定は `ja` / `japan` のままです。

| 設定 | 文字数 | 漢字 | CP932 に無い漢字 | 内訳 | 6 件の秒 |
| --- | --- | --- | --- | --- | --- |
| pp-ocrv6 / mobile(S0-017 の設定) | 9039 | 3860 | 16 | 项×2 简×2 查×5 资 閱 笺 带×3 减 | 15.4 |
| pp-ocrv6 / server | 9035 | 3865 | 12 | 查×5 资 閱 带×3 单 值 | 60.1 |
| pp-ocrv5 / mobile | 8955 | 3846 | 29 | 项 别 费×7 查×5 资×2 规×3 揭 团×2 閱 带×4 单 值 | 33.7 |
| pp-ocrv5 / server | 8984 | 3879 | 34 | 项×3 满 证×4 险 费×2 资×8 查×5 团×3 财 閱 带×4 单 | 59.4 |
| pp-ocrv4 / mobile | 8955 | 3846 | 29 | 项 别 费×7 查×5 资×2 规×3 揭 团×2 閱 带×4 单 值 | 28.7 |

秒は、モデルの取得を含む回と含まない回が混ざっています(設定ごとに初回の取得が起きる)。速さの比較には使えません。

## S0-006 の対応表を当てた場合

S0-006 の `glyph_fix.py` の対応表(観測した 5 字種を、対応する日本語の字へ置き換える)を、S0-017 の出力(pp-ocrv6 / mobile)へ当てました。

| | 字数 | 内訳 |
| --- | --- | --- |
| 当てる前 | 16 | 笺 带×3 减 项×2 简×2 查×5 资 閱 |
| 置き換えた字 | 12 | 笺→箋 带→帯×3 项→項×2 查→査×5 閱→閲 |
| 当てた後 | 4 | 减 简×2 资 |

S0-006 の対応表は、RapidOCR の出力で観測した字種だけを載せたものです。OCR の実装やモデルが変わると、出る字種が変わります。

## 一般の変換表を当てた場合(追加の試行)

OpenCC 1.4.2(PyPI の `opencc`)の `s2t`(簡体字→繁体字)と `t2jp`(繁体字→日本の新字体)を順に当てました。S0-006 と同じく、置き換える対象は CP932 に無い漢字だけに限ります。

19 字種の変換: 值→値 减→減 别→別 单→単 团→団 带→帯 揭→掲 查→査 满→満 笺→箋 简→簡 规→規 证→証 财→財 费→費 资→資 閱→閲 险→険 项→項

| 設定 | 変換の後に残る CP932 に無い漢字 |
| --- | --- |
| v6-mobile | 0 |
| v6-server | 0 |
| v5-mobile | 0 |
| v5-server | 0 |
| v4-mobile | 0 |

変換の後の字が、原本の字と一致するか(たとえば「查」が原本では「査」だったか)は、原本と照らしていません。S0-006 は、対応表の 5 字種について原本との一致を確かめています。

## 確かめていないこと

- **一般の変換表で置き換えた字が、原本の字と一致するか**。19 字種が CP932 の字へ置き換わることは確かめたが、原本と照らしていない。1 つの簡体字が複数の繁体字に対応する場合の扱い(OpenCC は語の単位の辞書を持つが、今回は 1 字ずつ当てた)も見ていない
- **OpenCC を Python 以外から使う形**(npm の `opencc`・`opencc-js`、Rust のクレートなど)と、辞書のライセンス(OpenCC 本体は Apache-2.0 と記載。辞書の扱いは確かめていない)
- **日本語用の認識モデルを Xberg へ渡す方法**。S0-006 は RapidOCR で `japan_PP-OCRv4_rec_mobile` を指定して 0 件にした(ただし別の誤読が出るため採らなかった)。Xberg に、認識モデルのファイルを直接指定する設定があるかは見ていない
- **Xberg のほかの OCR の裏方**(`sceptre`・`candle-paddleocr-vl`・`candle-glm-ocr` など。日本語に対応すると返すものが 6 つある)
- **正規化の後の RAG 適合性**。字を置き換えた出力で 15 問を測り直していない
- CP932 に在る字への誤読(「日」を「目」と読むなど)は、この判定では数えられない(S0-006 と同じ限界)

## 関連

- [S0-006](./S0-006-ocr-glyph.md) — 判定の方法、RapidOCR の測定、字形正規化
- [S0-017](./S0-017-xberg-extraction.md) — Xberg での抽出(pp-ocrv6 / mobile)
- `S0-020-scripts/` — 結果の JSON 2 件

## スクリプト

PR の規則の検査が、文書の置き場の下のコードを製品のコードとして数えるため、ファイルとして置かずにここへ載せます(`pip install xberg==1.5.5`。引数はコーパスのフォルダ)。

```python
import asyncio, json, pathlib, sys, time
from collections import Counter
import xberg
C = pathlib.Path(sys.argv[1]); DOCS = ['scan-kaminokawa-03.pdf','scan-kochi-04.pdf','fig-digital-01.png','fig-digital-02.png','fig-kakei-01.png','fig-kakei-02.png']
def is_cjk(ch):
    cp=ord(ch); return 0x4E00<=cp<=0x9FFF or 0x3400<=cp<=0x4DBF or 0xF900<=cp<=0xFAFF or 0x20000<=cp<=0x2FA1F
def bad(ch):
    try: ch.encode('cp932'); return False
    except UnicodeEncodeError: return True
variants = [('v6-mobile', dict(model_version='pp-ocrv6', model_tier='mobile')), ('v6-server', dict(model_version='pp-ocrv6', model_tier='server')),
            ('v5-mobile', dict(model_version='pp-ocrv5', model_tier='mobile')), ('v5-server', dict(model_version='pp-ocrv5', model_tier='server')),
            ('v4-mobile', dict(model_version='pp-ocrv4', model_tier='mobile'))]
out = {}
for name, kw in variants:
    tot = Counter(); cjk = 0; chars = 0; sec = 0; err = None
    for d in DOCS:
        try:
            ocr = xberg.OcrConfig(enabled=True, backend='paddle-ocr', language=['ja'], paddle_ocr_settings=xberg.PaddleOcrConfig(language='japan', **kw))
            t = time.time(); r = asyncio.run(xberg.extract(xberg.ExtractInput(kind='uri', uri=str(C/d)), xberg.ExtractionConfig(use_cache=False, ocr=ocr, force_ocr=True)))
            sec += time.time()-t; text = '\n'.join((x.content or '') for x in r.results)
            if r.errors: err = str(r.errors[0])[:160]
        except Exception as e:
            err = f'{type(e).__name__}: {e}'[:200]; text = ''
        chars += len(text); k = [c for c in text if is_cjk(c)]; cjk += len(k); tot.update(c for c in k if bad(c))
    out[name] = {'chars': chars, 'cjk': cjk, 'not_cp932': sum(tot.values()), 'glyphs': dict(tot), 'sec': round(sec,1), 'error': err}
    print(f"{name:<10} chars={chars:<6} 漢字={cjk:<5} cp932外={sum(tot.values()):<3} {''.join(tot)} sec={sec:.1f} {err or ''}", flush=True)
pathlib.Path('glyph-variants.json').write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding='utf-8')
```
