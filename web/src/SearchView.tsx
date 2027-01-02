// 検索の結果と該当箇所。抜粋か付記を選ぶと、結果を残したまま、右に該当箇所を出す(F-003 基準 39・49〜51)
import { Badge, Button, Link } from '@fluentui/react-components';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, ReactNode, RefObject } from 'react';
import type { DocumentSearch, SearchHit, SearchTarget } from '@filetto/core';
import { useFilettoStore } from '@filetto/react';
import { readiness } from './client';
import { cutAtWords, excerptOf } from './highlight';
import { FileIcon } from './icons';
import { MESSAGES, reasonText } from './messages';
import { nameOf, pictureOf } from './names';
import { Original } from './Preview';
import type { FullFile } from './Preview';
import type { DrawResult } from './original';

const locationOf = (target: SearchTarget): SearchHit['location'] => (target.note ?? target.hit).location;

/** 同じ文書の箇所を、いちばん上に出たものの所へまとめる */
export function documentsOf(hits: readonly SearchHit[]): readonly (readonly SearchHit[])[] {
  const documents = new Map<string, SearchHit[]>();
  for (const hit of hits) {
    const key = hit.files.map((file) => file.path).join('\n');
    documents.set(key, [...(documents.get(key) ?? []), hit]);
  }
  return [...documents.values()];
}

/** 枠の中なら、どこを押しても、その箇所(文書の名前なら最初の箇所)を開く */
const openPlace = (event: MouseEvent<HTMLElement>): void => {
  const target = event.target as Element;
  if (target.closest('button') === null) (target.closest('.place') ?? event.currentTarget).querySelector<HTMLButtonElement>('button:enabled')?.click();
};

export function SearchView({ search, onAgain, onEnlarge }: { search: DocumentSearch; onAgain: () => void; onEnlarge: (file: FullFile) => void }): ReactNode {
  const state = useFilettoStore(search);
  const { hits, selected } = state;
  const documents = useMemo(() => documentsOf(hits), [hits]);
  const { pending, preparing } = useFilettoStore(readiness);
  const isWaiting = pending > 0 || preparing;
  /** 準備中のファイルが在る間に出した結果 */
  const [early, setEarly] = useState<readonly SearchHit[] | null>(null);
  useEffect(() => {
    if (isWaiting) setEarly(hits);
  }, [isWaiting, hits]);
  const wasShort = state.pending > 0 || state.preparing === true;
  useEffect(() => {
    if (wasShort) void readiness.refresh().then(() => setEarly(hits));
  }, [wasShort, hits]);
  // 新しい結果は、いちばん上から見せる
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => void content.current?.scrollTo(0, 0), [hits]);
  const title = useRef<HTMLHeadingElement>(null);
  const origin = useRef<HTMLElement | null>(null);

  const leave = (): void => {
    if (selected === null) return;
    search.clearSelection();
    origin.current?.focus();
  };
  /** 選んでいる箇所の文書を、窓の全体で開く。場所の枠は、原本を描く形式にだけ付く */
  const enlarge = (): void => {
    const file = selected?.hit.files[0];
    if (selected === null || file === undefined) return;
    const location = locationOf(selected);
    const name = nameOf(file.path);
    const isDrawn = state.passage?.status === 'original' && location.status === 'known' && pictureOf(name) !== 'office';
    onEnlarge({ id: file.id, name, ...(isDrawn ? { place: { url: search.contentUrl(selected), location } } : {}) });
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || selected === null) return;
    event.preventDefault();
    event.stopPropagation();
    leave();
  };
  // 選んだら、該当箇所の見出しへ移る(読み上げと、キーボードでの操作のため)
  useEffect(() => {
    if (selected !== null) title.current?.focus();
  }, [selected]);

  const choice = (target: SearchTarget, text: ReactNode, className: string): ReactNode => {
    const { onClick, ...props } = search.getTargetProps(target);
    const location = locationOf(target);
    return (
      <>
        <button {...props} type="button" className={className} onClick={(event) => { origin.current = event.currentTarget; onClick(); }}>{text}</button>
        {location.status !== 'known' ? <span className="quiet">{MESSAGES.unknownPlace}</span> : target.note === undefined && <span className="quiet">{location.label}</span>}
      </>
    );
  };
  const waiting = state.pending + state.failed;
  const rest = waiting - state.unprocessed.length;
  return (
    <div className="search-view" onKeyDown={onKeyDown}>
      <div ref={content} className="content">
        {state.mode === 'text-only' && <p className="quiet">{MESSAGES.textOnly}</p>}
        {early === hits && !isWaiting && state.searched && <p className="again">{MESSAGES.caughtUp} <Button size="small" onClick={onAgain}>{MESSAGES.searchAgain}</Button></p>}
        {state.searched && state.error === null && <p className="quiet">{hits.length === 0 ? (state.preparing === true ? MESSAGES.preparing : MESSAGES.notFound(state.query)) : state.weak === true ? MESSAGES.weak : MESSAGES.found(documents.length, hits.length)}</p>}
        {waiting > 0 && (
          <details className="unprocessed">
            <summary>{MESSAGES.unprocessed(waiting)}</summary>
            <ul>
              {state.unprocessed.map(({ path, reason }) => <li key={path}><span>{path}</span> <span className="quiet">{reasonText(reason)}</span></li>)}
              {rest > 0 && <li className="quiet">{MESSAGES.unprocessedRest(rest)}</li>}
            </ul>
          </details>
        )}
        {hits.length > 0 && (
          <ul className="hits" role="list" aria-label={MESSAGES.hitsLabel} onDoubleClick={enlarge}>
            {documents.map((places, order) => (
              <li key={order} onClick={openPlace}>
                <FileIcon name={nameOf(places[0]?.files[0]?.path ?? '')} size={32} />
                <div>
                  {places[0]?.files.map((file) => <strong key={file.path}>{file.path}</strong>)}
                  {places.map((hit, index) => (
                    <div key={index} className="place">
                      {hit.match !== undefined && <Badge appearance="tint" color={hit.match === 'words' ? 'brand' : 'informative'}>{MESSAGES[hit.match]}</Badge>}
                      {choice({ hit }, cutAtWords(excerptOf(hit.text, state.query), state.query).map((part, at) => (part.isWord ? <mark key={at}>{part.text}</mark> : part.text)), 'excerpt')}
                      {hit.notes.map((note, at) => <Fragment key={at}>{choice({ hit, note }, note.message, 'hit-note')}</Fragment>)}
                    </div>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {selected !== null && (
        <section className="pane" aria-label={MESSAGES.passageLabel}>
          <PassageView search={search} target={selected} title={title} onEnlarge={enlarge} onClose={leave} />
        </section>
      )}
    </div>
  );
}

function PassageView({ search, target, title, onEnlarge, onClose }: { search: DocumentSearch; target: SearchTarget; title: RefObject<HTMLHeadingElement | null>; onEnlarge: () => void; onClose: () => void }): ReactNode {
  const { passage } = useFilettoStore(search);
  const location = locationOf(target);
  const heading = MESSAGES.passageTitle(nameOf(target.hit.files[0]?.path ?? ''), location.status === 'known' ? location.label : '');
  const [drawn, setDrawn] = useState<{ readonly target: SearchTarget; readonly status: DrawResult['status'] } | null>(null);
  const mark = useRef<HTMLElement>(null);
  const isText = passage?.status === 'text';
  useEffect(() => {
    if (!isText) return;
    mark.current?.scrollIntoView({ block: 'nearest' });
    void search.reportShown(target);
  }, [search, target, isText]);
  if (passage === null) return null;

  // 原本を描く形式では、描けたかどうかが結果になる。同じ箇所を選び直しても描き直さないので、中身で比べる
  const status = passage.status !== 'original' ? passage.status : drawn?.target.hit === target.hit && drawn.target.note === target.note ? drawn.status : 'loading';
  const text = { loading: MESSAGES.passageLoading, changed: MESSAGES.passageChanged, missing: MESSAGES.passageMissing, error: MESSAGES.passageFailed, failed: MESSAGES.passageFailed, text: '', drawn: '' }[status];
  return (
    <>
      <h2 ref={title} tabIndex={-1}>{heading}</h2>
      <div className="pane-actions">
        {status !== 'missing' && status !== 'changed' && <Link href={search.contentUrl(target)} download>{MESSAGES.saveOriginal}</Link>}
        {status !== 'missing' && status !== 'changed' && <Button size="small" onClick={onEnlarge}>{MESSAGES.enlarge}</Button>}
        <Button size="small" onClick={onClose}>{MESSAGES.close}</Button>
      </div>
      {text !== '' && <p>{text}</p>}
      {passage.status === 'text' && <p className="sheet text" onDoubleClick={onEnlarge}>{passage.before}<mark ref={mark}>{passage.text}</mark>{passage.after}</p>}
      {passage.status === 'original' && location.status === 'known' && (status === 'loading' || status === 'drawn') && (
        <div className="sheet" onDoubleClick={onEnlarge}>
          <Original
            url={search.contentUrl(target)}
            location={location}
            label={heading}
            onResult={(result) => {
              setDrawn({ target, status: result.status });
              if (result.status === 'drawn') void search.reportShown(target);
            }}
          />
        </div>
      )}
    </>
  );
}
