import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { SearchTarget } from '@filetto/core';
import { useFilettoStore } from '@filetto/react';
import { drawOriginal } from '../../../web/src/original';
import { BASE, extensionOf, search } from './filetto';
import type { Entry } from './filetto';

/** 原本(PDF のページか画像)を描く */
function Original({ url, location, label }: { url: string; location: Parameters<typeof drawOriginal>[1]; label: string }): ReactNode {
  const holder = useRef<HTMLDivElement>(null);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let live = true;
    setBusy(true);
    void drawOriginal(url, location, { label, width: Math.max(320, holder.current?.clientWidth ?? 0) }).then((result) => {
      if (!live) return;
      setBusy(false);
      setProblem(result.status === 'drawn' ? '' : 'このページを表示できませんでした。保存して確かめてください');
      holder.current?.replaceChildren(...(result.status === 'drawn' ? [result.figure] : []));
      if (result.status === 'drawn') result.figure.querySelector('.mark-area')?.scrollIntoView({ block: 'center' });
    });
    return () => { live = false; };
  }, [url, location, label]);
  return (<>{problem !== '' && <p className="quiet">{problem}</p>}<div className="sheet" aria-busy={busy} ref={holder} /></>);
}

/** 一覧で選んだファイルの中身 */
export function FilePreview({ entry }: { entry: Entry }): ReactNode {
  const [page, setPage] = useState(1);
  const [text, setText] = useState<string | null>(null);
  const extension = extensionOf(entry.name);
  const isPdf = extension === 'pdf';
  const drawn = isPdf || ['png', 'jpg', 'jpeg'].includes(extension);
  useEffect(() => {
    setPage(1);
    setText(null);
    if (drawn) return;
    let live = true;
    void fetch(`${BASE}/api/documents/${entry.id}/text?start=0&length=4000`)
      .then(async (response) => (response.ok ? ((await response.json()) as { text: string }).text : ''))
      .catch(() => '')
      .then((value) => { if (live) setText(value); });
    return () => { live = false; };
  }, [entry.id, drawn]);
  const [location, setLocation] = useState<Parameters<typeof drawOriginal>[1]>();
  useEffect(() => {
    setLocation({ status: 'known', label: '', range: { start: 0, length: 0 }, positions: [isPdf ? { kind: 'page-box', page } : { kind: 'image-quad' }] });
  }, [page, isPdf, entry.id]);
  if (!drawn) {
    if (text === null) return <p className="quiet">開いています</p>;
    if (text === '') return <p className="quiet">まだ読み取っている途中か、文字の無いファイルです</p>;
    return (<><p className="quiet">文字だけを表示しています。体裁は保存して確かめてください</p><div className="sheet sheet-text">{text}</div></>);
  }
  return (
    <>
      {isPdf && (
        <div className="pager">
          <button type="button" disabled={page === 1} onClick={() => setPage(page - 1)}>前のページ</button>
          <span>{page} ページ</span>
          <button type="button" onClick={() => setPage(page + 1)}>次のページ</button>
        </div>
      )}
      {location !== undefined && <Original url={`${BASE}/api/documents/${entry.id}/content`} location={location} label={entry.name} />}
    </>
  );
}

/** 検索で見つかった箇所 */
export function PassagePreview({ target }: { target: SearchTarget }): ReactNode {
  const { passage } = useFilettoStore(search);
  const location = (target.note ?? target.hit).location;
  const mark = useRef<HTMLElement>(null);
  useEffect(() => mark.current?.scrollIntoView({ block: 'center' }), [passage]);
  if (passage === null || location.status !== 'known') return null;
  if (passage.status === 'original') return <Original url={search.contentUrl(target)} location={location} label={target.hit.files[0]?.name ?? ''} />;
  if (passage.status === 'text') return <div className="sheet sheet-text">{passage.before}<mark ref={mark}>{passage.text}</mark>{passage.after}</div>;
  if (passage.status === 'loading') return <p className="quiet">開いています</p>;
  return <p className="quiet">{passage.status === 'changed' ? '探した後に書き換えられました。もう一度探してください' : passage.status === 'missing' ? '探した後に、ファイルが無くなりました' : 'この箇所を表示できませんでした'}</p>;
}
