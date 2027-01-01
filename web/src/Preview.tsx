// 右のウィンドウ。選んだファイルの中身(プレビュー)と、選んだ項目の情報(詳細)
import { Button, Link } from '@fluentui/react-components';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { FileEntry } from '@filetto/core';
import { useFilettoStore } from '@filetto/react';
import { client, contentUrl, pdfUrl, readText } from './client';
import { EntryIcon } from './icons';
import { errorText, MESSAGES, reasonText } from './messages';
import { dateOf, parentOf, pictureOf, placeName, sizeOf, typeOf } from './names';
import { drawOriginal } from './original';
import type { DrawResult, KnownLocation } from './original';

/** 文字を読める細かさで描くための、幅の下限 */
const MINIMUM_WIDTH = 320;

/** 原本(PDF のページか画像)を描く。描いている間に対象が替わったら、結果を捨てる */
export function Original({ url, location, label, onResult }: { url: string; location: KnownLocation; label: string; onResult: (result: DrawResult) => void }): ReactNode {
  const holder = useRef<HTMLDivElement>(null);
  const latest = useRef(onResult);
  latest.current = onResult;
  useEffect(() => {
    let live = true;
    void drawOriginal(url, location, { label, width: Math.max(MINIMUM_WIDTH, holder.current?.clientWidth ?? 0) }).then((result) => {
      if (!live) return;
      if (result.status === 'drawn') {
        holder.current?.replaceChildren(result.figure);
        result.figure.querySelector('.mark-area')?.scrollIntoView({ block: 'center', inline: 'nearest' });
      }
      latest.current(result);
    });
    return () => {
      live = false;
    };
  }, [url, location, label]);
  return <div ref={holder} />;
}

/** ページ全体を指す位置 */
const wholePage = (kind: 'page-box' | 'image-quad', page: number): KnownLocation => ({ status: 'known', label: '', range: { start: 0, length: 0 }, positions: [kind === 'page-box' ? { kind, page } : { kind }] });

/** 読み取った文字。体裁は無い */
function TextPreview({ id }: { id: string }): ReactNode {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void readText(id).then((value) => {
      if (live) setText(value);
    });
    return () => {
      live = false;
    };
  }, [id]);
  if (text === null) return <p className="quiet">{MESSAGES.passageLoading}</p>;
  if (text === '') return <p className="quiet">まだ読み取っている途中か、文字の無いファイルです</p>;
  return (
    <>
      <p className="quiet">文字だけを表示しています</p>
      <div className="sheet text">{text}</div>
    </>
  );
}

/** 呼ぶ側は、ファイルごとに key を替える */
export function FilePreview({ entry }: { entry: FileEntry & { readonly id: string } }): ReactNode {
  const picture = pictureOf(entry.name);
  const [page, setPage] = useState(1);
  const [state, setState] = useState<{ readonly status: 'loading' | 'failed' } | { readonly status: 'drawn'; readonly pages: number }>({ status: 'loading' });
  const [location, setLocation] = useState(() => wholePage(picture === 'image' ? 'image-quad' : 'page-box', 1));
  const turn = (to: number): void => {
    setPage(to);
    setLocation(wholePage('page-box', to));
  };
  if (picture === null || state.status === 'failed') return <TextPreview id={entry.id} />;
  return (
    <>
      {picture !== 'image' && state.status === 'drawn' && (
        <div className="pager">
          <Button size="small" disabled={page === 1} onClick={() => turn(page - 1)}>前のページ</Button>
          <span>{page} / {state.pages} ページ</span>
          <Button size="small" disabled={page === state.pages} onClick={() => turn(page + 1)}>次のページ</Button>
        </div>
      )}
      {state.status === 'loading' && <p className="quiet">{MESSAGES.passageLoading}</p>}
      <div className="sheet">
        <Original url={picture === 'office' ? pdfUrl(entry.id) : contentUrl(entry.id)} location={location} label={entry.name} onResult={(result) => setState(result.status === 'drawn' ? { status: 'drawn', pages: result.pages } : { status: 'failed' })} />
      </div>
    </>
  );
}

function Versions({ path }: { path: string }): ReactNode {
  const [list] = useState(() => client.createVersionList());
  const { versions, loading, error } = useFilettoStore(list);
  useEffect(() => void list.load(path), [list, path]);
  if (error !== null) return <p className="quiet">{errorText(error.code)}</p>;
  if (versions.length === 0) return <p className="quiet">{loading ? MESSAGES.passageLoading : '保管したバージョンはまだありません'}</p>;
  return (
    <ul className="versions" aria-label="以前のバージョン">
      {[...versions].sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt)).map((version) => (
        <li key={version.versionId}>
          <Link href={list.getContentUrl(version)} download>{dateOf(version.savedAt)}</Link>
          <span>{sizeOf(version.size)}</span>
        </li>
      ))}
    </ul>
  );
}

export function Details({ entries, folder, count }: { entries: readonly FileEntry[]; folder: string; count: number }): ReactNode {
  const [entry] = entries;
  if (entry === undefined || entries.length > 1) {
    return (
      <div className="facts">
        <EntryIcon entry={{ name: '', kind: 'directory' }} size={96} />
        <h2>{entry === undefined ? placeName(folder) : `${entries.length} 個の項目を選択`}</h2>
        <p className="quiet">{entry === undefined ? `${count} 個の項目` : sizeOf(entries.reduce((sum, { size }) => sum + size, 0))}</p>
      </div>
    );
  }
  const isFile = entry.kind === 'file';
  return (
    <div className="facts">
      <EntryIcon entry={entry} size={96} />
      <h2>{entry.name}</h2>
      <dl>
        <dt>種類</dt><dd>{typeOf(entry)}</dd>
        {isFile && <><dt>サイズ</dt><dd>{sizeOf(entry.size)}</dd></>}
        <dt>ファイルの場所</dt><dd>{parentOf(entry.path) === '' ? placeName('') : parentOf(entry.path)}</dd>
        <dt>更新日時</dt><dd>{dateOf(entry.modifiedAt)}</dd>
        {(entry.readiness === 'pending' || entry.readiness === 'failed') && <><dt>検索</dt><dd>{entry.readiness === 'pending' ? MESSAGES.starting : MESSAGES.unreadable(reasonText(entry.readinessReason))}</dd></>}
      </dl>
      {isFile && <><h3>以前のバージョン</h3><Versions path={entry.path} /></>}
    </div>
  );
}
