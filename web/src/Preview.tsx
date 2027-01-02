// 右のウィンドウ。選んだファイルの中身(プレビュー)と、選んだ項目の情報(詳細)
import { Button, Dialog, DialogSurface, DialogTitle, Link } from '@fluentui/react-components';
import { DismissRegular, ZoomInRegular, ZoomOutRegular } from '@fluentui/react-icons';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { FileEntry } from '@filetto/core';
import { useFilettoStore } from '@filetto/react';
import { client, contentUrl, isCurrent, pdfUrl, readText, TEXT_LENGTH } from './client';
import { EntryIcon } from './icons';
import { errorText, MESSAGES, reasonText } from './messages';
import { dateOf, parentOf, pictureOf, placeName, sizeOf, typeOf } from './names';
import { drawOriginal } from './original';
import type { DrawResult, KnownLocation } from './original';

/** 文字を読める細かさで描くための、幅の下限 */
const MINIMUM_WIDTH = 320;
/** 窓の全体で見せるときに描く幅。400% に拡大しても字を読める */
const LARGE_WIDTH = 1600;
const ZOOMS = [50, 75, 100, 125, 150, 200, 300, 400] as const;

/** 原本(PDF のページか画像)を描く。描いている間に対象が替わったら、結果を捨てる */
export function Original({ url, location, label, width, onResult }: { url: string; location: KnownLocation; label: string; /** 省略は、置いた場所の幅 */ width?: number; onResult: (result: DrawResult) => void }): ReactNode {
  const holder = useRef<HTMLDivElement>(null);
  const latest = useRef(onResult);
  latest.current = onResult;
  useEffect(() => {
    let live = true;
    void drawOriginal(url, location, { label, width: width ?? Math.max(MINIMUM_WIDTH, holder.current?.clientWidth ?? 0) }).then((result) => {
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
  }, [url, location, label, width]);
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
      <p className="quiet">{[...text].length < TEXT_LENGTH ? '文字だけを表示しています' : `文字だけを、先頭の ${TEXT_LENGTH.toLocaleString('ja-JP')} 字まで表示しています`}</p>
      <div className="sheet text">{text}</div>
    </>
  );
}

export type StoredFile = FileEntry & { readonly id: string };
/** 窓の全体で見せるもの。place は、枠を付けて最初に見せる箇所と、検索したときの内容の URL */
export interface FullFile extends Pick<StoredFile, 'id' | 'name'> {
  readonly place?: { readonly url: string; readonly location: KnownLocation };
}

/** 呼ぶ側は、ファイルごとに key を替える。isLarge は、窓の全体で見せるとき */
export function FilePreview({ entry, isLarge = false }: { entry: FullFile; isLarge?: boolean }): ReactNode {
  const [zoom, setZoom] = useState<(typeof ZOOMS)[number]>(100);
  const picture = pictureOf(entry.name);
  const { place } = entry;
  const [first] = place?.location.positions ?? [];
  const start = typeof first?.page === 'number' ? first.page : 1;
  const [page, setPage] = useState(start);
  const [state, setState] = useState<{ readonly status: 'loading' | 'failed' } | { readonly status: 'drawn'; readonly pages: number }>({ status: 'loading' });
  const [location, setLocation] = useState(() => place?.location ?? wholePage(picture === 'image' ? 'image-quad' : 'page-box', 1));
  const turn = (to: number): void => {
    setPage(to);
    setLocation(place !== undefined && to === start ? place.location : wholePage('page-box', to));
  };
  const step = (by: number): void => setZoom(ZOOMS[ZOOMS.indexOf(zoom) + by] ?? zoom);
  if (picture === null || state.status === 'failed') return <TextPreview id={entry.id} />;
  return (
    <>
      {isLarge && state.status === 'drawn' && (
        <div className="zoom" role="group" aria-label="表示の倍率">
          <Button icon={<ZoomOutRegular />} aria-label="縮小" title="縮小" disabledFocusable={zoom === ZOOMS[0]} onClick={() => step(-1)} />
          <span>{zoom}%</span>
          <Button icon={<ZoomInRegular />} aria-label="拡大" title="拡大" disabledFocusable={zoom === ZOOMS.at(-1)} onClick={() => step(1)} />
        </div>
      )}
      {picture !== 'image' && state.status === 'drawn' && (
        <div className="pager">
          <Button size="small" disabled={page === 1} onClick={() => turn(page - 1)}>前のページ</Button>
          <span>{page} / {state.pages} ページ</span>
          <Button size="small" disabled={page === state.pages} onClick={() => turn(page + 1)}>次のページ</Button>
        </div>
      )}
      {state.status === 'loading' && <p className="quiet">{MESSAGES.passageLoading}</p>}
      <div className={isLarge ? 'large' : 'sheet'} style={{ '--zoom': zoom / 100 } as object}>
        <Original {...(isLarge ? { width: LARGE_WIDTH } : {})} url={place?.url ?? (picture === 'office' ? pdfUrl(entry.id) : contentUrl(entry.id))} location={location} label={entry.name} onResult={(result) => setState(result.status === 'drawn' ? { status: 'drawn', pages: result.pages } : { status: 'failed' })} />
      </div>
    </>
  );
}

/** 窓の全体を使うプレビュー。Esc か「閉じる」で、元の一覧へ戻る */
export function FullPreview({ entry, onClose }: { entry: FullFile; onClose: () => void }): ReactNode {
  return (
    <Dialog open onOpenChange={(_event, { open }) => { if (!open) onClose(); }}>
      <DialogSurface className="full-preview">
        <div className="full-heads">
          <DialogTitle action={null}>{entry.name}</DialogTitle>
          <Button appearance="subtle" icon={<DismissRegular />} aria-label={MESSAGES.close} title={`${MESSAGES.close} (Esc)`} onClick={onClose} />
        </div>
        <FilePreview entry={entry} isLarge />
      </DialogSurface>
    </Dialog>
  );
}

function Versions({ entry: { path, id, size } }: { entry: FileEntry }): ReactNode {
  const [list] = useState(() => client.createVersionList());
  const { versions, loading, error } = useFilettoStore(list);
  /** いまの内容と同じバージョン。null は、確かめている途中 */
  const [current, setCurrent] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void list.load(path).then(async () => {
      let same = '';
      // 同じ内容は 1 つのハッシュになるので、大きさの合うものだけを、ハッシュごとに 1 回確かめる
      for (const hash of new Set(list.getState().versions.filter((version) => version.size === size).map((version) => version.contentHash).reverse())) {
        if (id === undefined || !(await isCurrent(id, hash))) continue;
        same = hash;
        break;
      }
      if (live) setCurrent(same);
    });
    return () => {
      live = false;
    };
  }, [list, path, id, size]);
  const older = versions.filter((version) => version.contentHash !== current);
  if (error !== null) return <p className="quiet">{errorText(error.code)}</p>;
  if (loading || current === null) return <p className="quiet">{MESSAGES.passageLoading}</p>;
  if (older.length === 0) return <p className="quiet">以前のバージョンはありません</p>;
  return (
    <ul className="versions" aria-label="以前のバージョン">
      {[...older].sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt)).map((version) => (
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
        <p className="quiet">{entry === undefined ? `${count} 個の項目` : entries.some(({ kind }) => kind === 'file') && sizeOf(entries.reduce((sum, { size }) => sum + size, 0))}</p>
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
      {isFile && <><h3>以前のバージョン</h3><Versions key={`${entry.path} ${entry.modifiedAt}`} entry={entry} /></>}
    </div>
  );
}
