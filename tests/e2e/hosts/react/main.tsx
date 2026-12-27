// 利用者のアプリに当たる最小のページ(React)。アダプタの公開の形(useFilettoStore)だけを使い、
// 操作と属性の組は、コアのストアを直接呼ぶ。
import { createRoot } from 'react-dom/client';
import { createFilettoClient } from '@filetto/core';
import { useFilettoStore } from '@filetto/react';

const client = createFilettoClient({ baseUrl: '/filetto' });
const browser = client.createFileBrowser();
const trash = client.createTrash();

function App() {
  const state = useFilettoStore(browser);
  const trashState = useFilettoStore(trash);
  return (
    <>
      <nav data-testid="breadcrumbs">
        {browser.getBreadcrumbs().map((crumb, index) => (
          <button key={crumb.path} type="button" data-testid="crumb" {...browser.getBreadcrumbProps(index)}>
            {crumb.name === '' ? 'root' : crumb.name}
          </button>
        ))}
      </nav>
      <button data-testid="up" {...browser.getActionProps('up')}>
        up
      </button>
      <button type="button" data-testid="go-missing" onClick={() => void browser.navigate('nope')}>
        go-missing
      </button>
      <p data-testid="error">{state.error?.code ?? ''}</p>
      <p data-testid="loading">{String(state.loading)}</p>
      <ul data-testid="list" {...browser.getListProps()}>
        {state.entries.map((entry) => (
          <li key={entry.path} {...browser.getRowProps(entry)}>
            <span data-testid="name">{entry.name}</span>
            <button data-testid="remove" {...browser.getRemoveProps(entry)}>
              remove
            </button>
          </li>
        ))}
      </ul>
      <button type="button" data-testid="load-trash" onClick={() => void trash.load()}>
        load-trash
      </button>
      <ul data-testid="trash">
        {trashState.items.map((item) => (
          <li key={item.id}>
            <span data-testid="original-path">{item.originalPath}</span>
            <span data-testid="remaining-days">{String(item.remainingDays)}</span>
            <button data-testid="restore" {...trash.getRestoreProps(item)}>
              restore
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

const target = document.getElementById('app');
if (target === null) throw new Error('#app が在りません');
createRoot(target).render(<App />);
void browser.navigate('docs');
