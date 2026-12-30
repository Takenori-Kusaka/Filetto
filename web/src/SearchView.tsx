// 検索の結果と該当箇所。抜粋か付記を選ぶと、結果を残したまま、右に該当箇所を出す(F-003 基準 39・49〜51)
import { Button, Link } from '@fluentui/react-components';
import { Fragment, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import type { DocumentSearch, SearchHit, SearchTarget } from '@filetto/core';
import { useFilettoStore } from '@filetto/react';
import { FileIcon } from './icons';
import { MESSAGES } from './messages';
import { nameOf } from './names';
import { Original } from './Preview';
import type { DrawResult } from './original';

const locationOf = (target: SearchTarget): SearchHit['location'] => (target.note ?? target.hit).location;

export function SearchView({ search }: { search: DocumentSearch }): ReactNode {
  const state = useFilettoStore(search);
  const { hits, selected } = state;
  const title = useRef<HTMLHeadingElement>(null);
  const origin = useRef<HTMLElement | null>(null);

  const leave = (): void => {
    if (selected === null) return;
    search.clearSelection();
    origin.current?.focus();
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

  const choice = (target: SearchTarget, text: string, className: string): ReactNode => {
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
      <div className="content">
        {state.mode === 'text-only' && <p className="quiet">{MESSAGES.textOnly}</p>}
        {waiting > 0 && (
          <details className="unprocessed">
            <summary>{MESSAGES.unprocessed(waiting)}</summary>
            <ul>
              {state.unprocessed.map(({ path, reason }) => <li key={path}><span>{path}</span> <span className="quiet">{MESSAGES.reasons[reason] ?? MESSAGES.unknownReason}</span></li>)}
              {rest > 0 && <li className="quiet">{MESSAGES.unprocessedRest(rest)}</li>}
            </ul>
          </details>
        )}
        {hits.length > 0 && (
          <ul className="hits" role="list" aria-label={MESSAGES.hitsLabel}>
            {hits.map((hit, index) => (
              <li key={index}>
                <FileIcon name={nameOf(hit.files[0]?.path ?? '')} size={32} />
                <div>
                  {hit.files.map((file) => <strong key={file.path}>{file.path}</strong>)}
                  {choice({ hit }, hit.text, 'excerpt')}
                  {hit.notes.map((note, at) => <Fragment key={at}>{choice({ hit, note }, note.message, 'hit-note')}</Fragment>)}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {selected !== null && (
        <section className="pane" aria-label={MESSAGES.passageLabel}>
          <PassageView search={search} target={selected} title={title} onClose={leave} />
        </section>
      )}
    </div>
  );
}

function PassageView({ search, target, title, onClose }: { search: DocumentSearch; target: SearchTarget; title: RefObject<HTMLHeadingElement | null>; onClose: () => void }): ReactNode {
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

  // 原本を描く形式では、描けたかどうかが結果になる
  const status = passage.status !== 'original' ? passage.status : drawn?.target === target ? drawn.status : 'loading';
  const text = { loading: MESSAGES.passageLoading, changed: MESSAGES.passageChanged, missing: MESSAGES.passageMissing, error: MESSAGES.passageFailed, failed: MESSAGES.passageFailed, text: '', drawn: '' }[status];
  return (
    <>
      <h2 ref={title} tabIndex={-1}>{heading}</h2>
      <div className="pane-actions">
        {status !== 'missing' && status !== 'changed' && <Link href={search.contentUrl(target)} download>{MESSAGES.saveOriginal}</Link>}
        <Button size="small" onClick={onClose}>{MESSAGES.close}</Button>
      </div>
      {text !== '' && <p>{text}</p>}
      {passage.status === 'text' && <p className="sheet text">{passage.before}<mark ref={mark}>{passage.text}</mark>{passage.after}</p>}
      {passage.status === 'original' && location.status === 'known' && (status === 'loading' || status === 'drawn') && (
        <div className="sheet">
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
