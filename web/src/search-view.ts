// 検索の画面。候補の抜粋か付記を選ぶと、候補の一覧を残したまま、横に該当箇所を出す。
// 入力の途中では検索しない(押すか Enter で検索する)。まだ検索できないファイルは、件数だけを 1 行で出す。
import type { DocumentSearch, DocumentSearchState, SearchHit, SearchTarget } from '@filetto/core';
import { bind } from '@filetto/dom';
import { element, propsSlot } from './dom';
import { errorText, MESSAGES } from './messages';
import { drawOriginal } from './original';

export interface SearchViewOptions {
  /** 操作の結果の知らせ(何件見つかった、など)を出す */
  readonly announce: (text: string) => void;
  /** この画面の誤りの文言を出す(誤りが無ければ空文字) */
  readonly showError: (text: string) => void;
}

/** 選べるもの 1 つ(候補の抜粋か付記)と、そのボタン */
interface Choice {
  readonly target: SearchTarget;
  readonly button: HTMLButtonElement;
  readonly apply: (props: object) => void;
}

const locationOf = (target: SearchTarget): SearchHit['location'] => (target.note ?? target.hit).location;

/** 原本を描く幅の下限。狭い画面でも、文字を読める細かさで描く */
const MINIMUM_WIDTH = 320;

export function mountSearchView(container: HTMLElement, search: DocumentSearch, options: SearchViewOptions): () => void {
  const form = element('form', { class: 'search', role: 'search' });
  const input = element('input', { type: 'search', 'aria-label': MESSAGES.searchLabel, autocomplete: 'off', maxlength: '1000' });
  form.append(input, element('button', { type: 'submit' }, MESSAGES.search));

  const textOnly = element('p', { class: 'note' }, MESSAGES.textOnly);
  const unprocessed = element('details', { class: 'unprocessed' });
  const unprocessedSummary = element('summary');
  const unprocessedList = element('ul');
  unprocessed.append(unprocessedSummary, unprocessedList);

  const results = element('div', { class: 'results' });
  const list = element('ul', { class: 'list', role: 'list', 'aria-label': MESSAGES.hitsLabel });
  const panel = element('section', { class: 'passage', 'aria-label': MESSAGES.passageLabel });
  const title = element('h2', { tabindex: '-1' });
  const body = element('div', { class: 'passage-body' });
  const save = element('a', { download: '' }, MESSAGES.saveOriginal);
  const close = element('button', { type: 'button' }, MESSAGES.close);
  const actions = element('div', { class: 'toolbar' });
  actions.append(save, close);
  panel.append(title, body, actions);
  results.append(list, panel);
  container.append(form, textOnly, unprocessed, results);

  let choices: readonly Choice[] = [];

  /** 選択を解いて、選んでいたボタンへ戻る */
  const leavePassage = (): void => {
    const { selected } = search.getState();
    if (selected === null) return;
    const origin = choices.find(({ target }) => target.hit === selected.hit && target.note === selected.note);
    search.clearSelection();
    (origin?.button ?? input).focus();
  };
  close.addEventListener('click', leavePassage);
  results.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || search.getState().selected === null) return;
    event.preventDefault();
    leavePassage();
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (input.value.trim() === '') return;
    options.announce(MESSAGES.searching);
    void search.search(input.value).then(() => {
      const state = search.getState();
      // 続けて検索したときは、最後の検索が終わってから知らせる
      if (state.loading) return;
      if (state.error !== null) options.announce('');
      else options.announce(state.hits.length === 0 ? MESSAGES.notFound(state.query) : MESSAGES.found(state.hits.length));
    });
  });

  const choiceOf = (target: SearchTarget, text: string, className: string): Choice => {
    const button = element('button', { class: className }, text);
    // 選んだら、該当箇所の見出しへ移る(読み上げと、キーボードでの操作のため)
    button.addEventListener('click', () => {
      void search.select(target);
      title.focus();
    });
    return { target, button, apply: propsSlot(button) };
  };

  const renderHits = (hits: readonly SearchHit[]): void => {
    const next: Choice[] = [];
    list.replaceChildren(
      ...hits.map((hit) => {
        const node = element('li', { class: 'hit', role: 'listitem' });
        const add = (target: SearchTarget, text: string, className: string): void => {
          const choice = choiceOf(target, text, className);
          next.push(choice);
          node.append(choice.button);
          const location = locationOf(target);
          if (location.status !== 'known') node.append(element('span', { class: 'kind' }, MESSAGES.unknownPlace));
          else if (target.note === undefined) node.append(element('span', { class: 'kind' }, location.label));
        };
        for (const file of hit.files) node.append(element('span', { class: 'name' }, file.path));
        add({ hit }, hit.text, 'excerpt');
        for (const note of hit.notes) add({ hit, note }, note.message, 'hit-note');
        return node;
      }),
    );
    choices = next;
  };

  const renderUnprocessed = (state: DocumentSearchState): void => {
    const count = state.pending + state.failed;
    unprocessed.hidden = count === 0;
    unprocessedSummary.textContent = MESSAGES.unprocessed(count);
    const rest = count - state.unprocessed.length;
    unprocessedList.replaceChildren(
      ...state.unprocessed.map(({ path, reason }) => {
        const node = element('li');
        node.append(element('span', { class: 'name' }, path), element('span', { class: 'kind' }, MESSAGES.reasons[reason] ?? MESSAGES.unknownReason));
        return node;
      }),
      ...(rest > 0 ? [element('li', { class: 'kind' }, MESSAGES.unprocessedRest(rest))] : []),
    );
  };

  /** 原本を描いて、枠で囲む。描いている間に別の箇所が選ばれたら、結果を捨てる */
  const showOriginal = async (target: SearchTarget): Promise<void> => {
    const location = locationOf(target);
    if (location.status !== 'known') return;
    body.replaceChildren(element('p', {}, MESSAGES.passageLoading));
    const width = Math.max(MINIMUM_WIDTH, body.clientWidth);
    const result = await drawOriginal(search.contentUrl(target), location, { label: title.textContent ?? '', width });
    if (search.getState().selected !== target) return;
    if (result.status !== 'drawn') {
      const text = { changed: MESSAGES.passageChanged, missing: MESSAGES.passageMissing, failed: MESSAGES.passageFailed }[result.status];
      body.replaceChildren(element('p', {}, text));
      save.hidden = result.status !== 'failed';
      return;
    }
    body.replaceChildren(result.figure);
    result.figure.querySelector('.mark-area')?.scrollIntoView({ block: 'center', inline: 'nearest' });
    void search.reportShown(target);
  };

  const renderPassage = ({ selected, passage }: DocumentSearchState): void => {
    panel.hidden = selected === null;
    results.classList.toggle('with-passage', selected !== null);
    if (selected === null || passage === null) {
      body.replaceChildren();
      return;
    }
    const location = locationOf(selected);
    title.textContent = MESSAGES.passageTitle(selected.hit.files[0]?.name ?? '', location.status === 'known' ? location.label : '');
    save.href = search.contentUrl(selected);
    save.hidden = passage.status === 'missing' || passage.status === 'changed';
    switch (passage.status) {
      case 'original':
        void showOriginal(selected);
        return;
      case 'text': {
        const text = element('p', { class: 'passage-text' });
        const mark = element('mark', {}, passage.text);
        text.append(passage.before, mark, passage.after);
        body.replaceChildren(text);
        mark.scrollIntoView({ block: 'nearest' });
        void search.reportShown(selected);
        return;
      }
      default: {
        const text = { loading: MESSAGES.passageLoading, changed: MESSAGES.passageChanged, missing: MESSAGES.passageMissing, error: MESSAGES.passageFailed }[passage.status];
        body.replaceChildren(element('p', {}, text));
      }
    }
  };

  let previous: DocumentSearchState | undefined;
  const render = (state: DocumentSearchState): void => {
    options.showError(errorText(state.error?.code));
    textOnly.hidden = state.mode !== 'text-only';
    if (previous === undefined || state.hits !== previous.hits) renderHits(state.hits);
    if (previous === undefined || state.unprocessed !== previous.unprocessed) renderUnprocessed(state);
    list.hidden = state.hits.length === 0;
    for (const { target, apply } of choices) {
      const { onClick: _coreClick, ...props } = search.getTargetProps(target);
      apply(props);
    }
    // 本文を届け直さないように、選んだ箇所が変わったときだけ描く
    if (previous === undefined || state.passage !== previous.passage || state.selected !== previous.selected) renderPassage(state);
    previous = state;
  };

  return bind(search, render);
}
