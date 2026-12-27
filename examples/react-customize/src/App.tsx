// React でのカスタマイズの見本。コアとアダプタの公開の API だけを使う(どちらも変更しない)。
import { useState } from 'react';
import type { ReactNode } from 'react';
import { createFilettoClient } from '@filetto/core';
import { useFilettoStore } from '@filetto/react';
import { MESSAGES, errorText } from './messages';
import type { Locale } from './messages';
import { CardRow, PlainRow } from './rows';

const client = createFilettoClient({ baseUrl: '/filetto' });
const browser = client.createFileBrowser();
void browser.navigate('docs');

const TOGGLES = ['theme', 'stripes', 'cards', 'breadcrumbs', 'app-button', 'locale', 'tailwind'] as const;
type Toggle = (typeof TOGGLES)[number];

export function App(): ReactNode {
  const state = useFilettoStore(browser);
  const [on, setOn] = useState<Readonly<Record<Toggle, boolean>>>({
    theme: false,
    stripes: false,
    cards: false,
    breadcrumbs: false,
    'app-button': false,
    locale: false,
    tailwind: false,
  });
  const [count, setCount] = useState(0);

  const locale: Locale = on.locale ? 'en' : 'ja';
  const messages = MESSAGES[locale];
  const tailwind = on.tailwind;

  return (
    <div data-testid="app" className="app" data-theme={on.theme ? 'contrast' : 'light'} data-locale={locale} data-stripes={on.stripes ? 'on' : 'off'}>
      <div className="switches">
        {TOGGLES.map((toggle) => (
          <button
            key={toggle}
            type="button"
            data-testid={`toggle-${toggle}`}
            aria-pressed={on[toggle]}
            onClick={() => setOn((current) => ({ ...current, [toggle]: !current[toggle] }))}
          >
            {messages.toggles[toggle]}
          </button>
        ))}
      </div>

      {/* ツールバーは利用者のマークアップ。コアの操作のボタンと、アプリのボタンを並べられる */}
      <div data-testid="toolbar" className="toolbar">
        <button data-testid="up" {...browser.getActionProps('up')}>
          {messages.up}
        </button>
        <button type="button" data-testid="go-missing" onClick={() => void browser.navigate('nope')}>
          {messages.goMissing}
        </button>
        {on['app-button'] && (
          <>
            <button type="button" data-testid="app-button" onClick={() => setCount((current) => current + 1)}>
              {messages.appButton}
            </button>
            <span data-testid="app-button-count">{count}</span>
          </>
        )}
      </div>

      {/* 要らない部品は、描かなければ消える */}
      {!on.breadcrumbs && (
        <nav data-testid="breadcrumbs" className="breadcrumbs">
          {browser.getBreadcrumbs().map((crumb, index) => (
            <button key={crumb.path} type="button" data-testid="crumb" className={tailwind ? 'font-semibold' : undefined} {...browser.getBreadcrumbProps(index)}>
              {crumb.name === '' ? messages.root : crumb.name}
            </button>
          ))}
        </nav>
      )}

      <p data-testid="error" className="error">
        {errorText(messages, state.error?.code)}
      </p>

      <ul data-testid="list" className="list" {...browser.getListProps()}>
        {state.entries.map((entry) => (
          <li key={entry.path} data-testid="row" className={tailwind ? 'row flex items-center justify-between' : 'row'} {...browser.getRowProps(entry)}>
            {on.cards ? <CardRow entry={entry} tailwind={tailwind} /> : <PlainRow entry={entry} />}
            {entry.kind === 'file' && (
              <button data-testid="remove" className={tailwind ? 'rounded' : undefined} {...browser.getRemoveProps(entry)}>
                {messages.remove}
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
