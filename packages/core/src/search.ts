import type { components } from './api-types.js';
import { ERROR_INVALID_RESPONSE } from './client.js';
import type { ApiCall, FilettoError } from './client.js';
import type { ActionProps } from './file-browser.js';
import { createStore } from './store.js';

/**
 * 文書の検索と、該当箇所の状態と操作(F-003 基準 49・52)。描画はせず、文言も持たない。
 * 操作は例外を投げず、誤りは状態に入る。
 */

export type SearchHit = Readonly<components['schemas']['SearchHit']>;
export type SearchNote = SearchHit['notes'][number];

/** 該当箇所として選ぶもの。note が在れば付記の場所、無ければ候補の場所 */
export interface SearchTarget {
  readonly hit: SearchHit;
  readonly note?: SearchNote;
}

export type Passage =
  | { readonly status: 'loading' }
  | { readonly status: 'text'; readonly before: string; readonly text: string; readonly after: string }
  /** 原本を描いて場所を囲む形式。原本は contentUrl から取得する */
  | { readonly status: 'original' }
  /** 検索した後に、内容が変わった */
  | { readonly status: 'changed' }
  /** 検索した後に、文書が無くなった */
  | { readonly status: 'missing' }
  | { readonly status: 'error'; readonly code: string };

export interface DocumentSearchState {
  /** いま表示している結果の検索語。まだ検索していなければ '' */
  readonly query: string;
  /** 1 回でも検索が成功したか */
  readonly searched: boolean;
  readonly mode: 'hybrid' | 'text-only' | null;
  /** サーバーが起動の直後で、文書を読み終えていないときだけ true。在る文書が、hits にも unprocessed にも出ないことが在る */
  readonly preparing?: boolean | undefined;
  /** match を求めたときだけ在る。検索語の言葉をすべて含む箇所が無く、意味もあまり近くない結果だけを返した */
  readonly weak?: boolean | undefined;
  /** まだ処理していないファイルの数 */
  readonly pending: number;
  /** 読み取りに失敗したファイルの数 */
  readonly failed: number;
  readonly unprocessed: readonly { readonly path: string; readonly reason: string }[];
  readonly hits: readonly SearchHit[];
  readonly loading: boolean;
  readonly error: FilettoError | null;
  readonly selected: SearchTarget | null;
  /** 選んだ箇所の中身。選んでいなければ null */
  readonly passage: Passage | null;
}

export interface DocumentSearch {
  getState(): DocumentSearchState;
  subscribe(listener: (state: DocumentSearchState) => void): () => void;
  /** 検索する。空の検索語では何もしない。続けて検索したら、最後の検索の結果だけを状態に入れる */
  search(query: string): Promise<void>;
  /** 該当箇所を選ぶ。場所の分からない対象では何もしない */
  select(target: SearchTarget): Promise<void>;
  clearSelection(): void;
  /** 選んだ箇所の原本の URL。検索した後に内容が変わっていれば、取得は 409 になる */
  contentUrl(target: SearchTarget): string;
  /** 該当箇所を表示し終えたことを知らせる。失敗しても状態を変えない */
  reportShown(target: SearchTarget): Promise<void>;
  /** 該当箇所を選ぶボタンへ展開する属性の組 */
  getTargetProps(target: SearchTarget): TargetProps;
}

export type TargetProps = ActionProps & { readonly 'aria-pressed': boolean };

/** 該当箇所の前後に付ける文脈の字数 */
const CONTEXT_CHARACTERS = 300;
/** 該当箇所が大きすぎたときに、先頭から読む字数 */
const REDUCED_CHARACTERS = 1000;

/** 原本を描いて示す位置の種類 */
const DRAWN_KINDS: ReadonlySet<string> = new Set(['page-box', 'image-quad']);

type SearchBody = Pick<DocumentSearchState, 'preparing' | 'pending' | 'failed' | 'unprocessed' | 'hits'> & { readonly mode: 'hybrid' | 'text-only' };

function searchBodyOf(body: unknown): SearchBody | null {
  const candidate = body as Partial<SearchBody> | null;
  if (!Array.isArray(candidate?.hits) || !Array.isArray(candidate.unprocessed)) return null;
  if (candidate.mode !== 'hybrid' && candidate.mode !== 'text-only') return null;
  if (typeof candidate.pending !== 'number' || typeof candidate.failed !== 'number') return null;
  return {
    mode: candidate.mode,
    // 前の版のサーバーの応答には無い
    preparing: candidate.preparing === true ? true : undefined,
    pending: candidate.pending,
    failed: candidate.failed,
    unprocessed: candidate.unprocessed,
    hits: candidate.hits,
  };
}

const locationOf = (target: SearchTarget): SearchHit['location'] => (target.note ?? target.hit).location;

const isSameTarget = (a: SearchTarget | null, b: SearchTarget): boolean => a !== null && a.hit === b.hit && a.note === b.note;

export interface DocumentSearchOptions {
  /** true なら、結果ごとの一致の種類(hits[].match)と、全体の weak も取得する */
  readonly match?: boolean;
}

export function createDocumentSearch(call: ApiCall, base: string, { match = false }: DocumentSearchOptions = {}): DocumentSearch {
  const store = createStore<DocumentSearchState>({
    query: '',
    searched: false,
    mode: null,
    ...(match ? { weak: false } : {}),
    pending: 0,
    failed: 0,
    unprocessed: [],
    hits: [],
    loading: false,
    error: null,
    selected: null,
    passage: null,
  });
  // 遅れて届いた応答を捨てるための、最後に始めた検索と選択の番号
  let lastSearch = 0;
  let lastSelection = 0;

  const documentPath = (target: SearchTarget): string => `/api/documents/${encodeURIComponent(target.hit.files[0]?.id ?? '')}`;

  const search = async (query: string): Promise<void> => {
    const trimmed = query.trim();
    if (trimmed === '') return;
    lastSearch += 1;
    const current = lastSearch;
    store.update({ loading: true });
    const result = await call('GET', `/api/search?q=${encodeURIComponent(trimmed)}${match ? '&include=match' : ''}`);
    if (current !== lastSearch) return;
    const body = result.ok ? searchBodyOf(result.body) : null;
    if (body === null) {
      store.update({ loading: false, error: { code: result.ok ? ERROR_INVALID_RESPONSE : result.code } });
      return;
    }
    lastSelection += 1;
    store.update({ ...body, ...(match ? { weak: (result as { body: { weak?: unknown } }).body.weak === true } : {}), query: trimmed, searched: true, loading: false, error: null, selected: null, passage: null });
  };

  /** 本文の範囲を読み、該当箇所とその前後に分ける */
  const readPassage = async (target: SearchTarget, range: { start: number; length: number }): Promise<Passage> => {
    const start = Math.max(0, range.start - CONTEXT_CHARACTERS);
    const lead = range.start - start;
    const read = (length: number): ReturnType<ApiCall> =>
      call('GET', `${documentPath(target)}/text?start=${start}&length=${length}&revision=${encodeURIComponent(target.hit.revision)}`);

    let result = await read(lead + range.length + CONTEXT_CHARACTERS);
    if (!result.ok && result.code === 'text-too-large') result = await read(lead + Math.min(range.length, REDUCED_CHARACTERS));
    if (!result.ok) {
      if (result.code === 'changed') return { status: 'changed' };
      if (result.code === 'not-found') return { status: 'missing' };
      return { status: 'error', code: result.code };
    }
    const text = (result.body as { text?: unknown } | null)?.text;
    if (typeof text !== 'string') return { status: 'error', code: ERROR_INVALID_RESPONSE };
    const characters = [...text];
    return {
      status: 'text',
      before: characters.slice(0, lead).join(''),
      text: characters.slice(lead, lead + range.length).join(''),
      after: characters.slice(lead + range.length).join(''),
    };
  };

  const select = async (target: SearchTarget): Promise<void> => {
    const location = locationOf(target);
    if (location.status !== 'known') return;
    lastSelection += 1;
    const current = lastSelection;
    if (DRAWN_KINDS.has(String(location.positions[0]?.kind))) {
      store.update({ selected: target, passage: { status: 'original' } });
      return;
    }
    store.update({ selected: target, passage: { status: 'loading' } });
    const passage = await readPassage(target, location.range);
    if (current === lastSelection) store.update({ passage });
  };

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    search,
    select,
    clearSelection() {
      lastSelection += 1;
      store.update({ selected: null, passage: null });
    },
    contentUrl: (target) => `${base}${documentPath(target)}/content?revision=${encodeURIComponent(target.hit.revision)}`,
    async reportShown(target) {
      await call('POST', `${documentPath(target)}/views`);
    },
    getTargetProps(target) {
      const disabled = locationOf(target).status !== 'known';
      return {
        type: 'button',
        disabled,
        'aria-disabled': disabled,
        'aria-pressed': isSameTarget(store.getState().selected, target),
        onClick: () => {
          if (!disabled) void select(target);
        },
      };
    },
  };
}
