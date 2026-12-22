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
