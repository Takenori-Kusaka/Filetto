<script>
  // 利用者のアプリに当たる最小のページ(Svelte)。アダプタの公開の形(toReadable)だけを使い、
  // 操作と属性の組は、コアのストアを直接呼ぶ。
  import { createFilettoClient } from '@filetto/core';
  import { toReadable } from '@filetto/svelte';

  const client = createFilettoClient({ baseUrl: '/filetto' });
  const browser = client.createFileBrowser();
  const trash = client.createTrash();

  const browserState = toReadable(browser);
  const trashState = toReadable(trash);

  // Svelte は、展開した属性のキー onxxx の xxx を、そのままの大文字・小文字で出来事の名前にする。
  // コアの属性の組のキー(onClick・onKeyDown・onDoubleClick)を、DOM の出来事の名前へ読み替える。
  const LISTENERS = { onClick: 'onclick', onKeyDown: 'onkeydown', onDoubleClick: 'ondblclick' };
  function forSvelte(props) {
    return Object.fromEntries(Object.entries(props).map(([key, value]) => [LISTENERS[key] ?? key, value]));
  }

  // 第 1 引数の状態は使わない。式の中で $browserState・$trashState を読ませ、状態が変わるたびに
  // 属性の組を取り直させるために受け取る(Svelte は、式が読んだ値が変わったときだけ、その式を評価し直す)。
  const crumbs = (_state) => browser.getBreadcrumbs();
  const crumbProps = (_state, index) => forSvelte(browser.getBreadcrumbProps(index));
  const actionProps = (_state, action) => forSvelte(browser.getActionProps(action));
  const listProps = (_state) => forSvelte(browser.getListProps());
  const rowProps = (_state, entry) => forSvelte(browser.getRowProps(entry));
  const removeProps = (_state, entry) => forSvelte(browser.getRemoveProps(entry));
  const restoreProps = (_state, item) => forSvelte(trash.getRestoreProps(item));

  void browser.navigate('docs');
</script>

<nav data-testid="breadcrumbs">
  {#each crumbs($browserState) as crumb, index (crumb.path)}
    <button type="button" data-testid="crumb" {...crumbProps($browserState, index)}>{crumb.name === '' ? 'root' : crumb.name}</button>
  {/each}
</nav>
<button data-testid="up" {...actionProps($browserState, 'up')}>up</button>
<button type="button" data-testid="go-missing" onclick={() => browser.navigate('nope')}>go-missing</button>
<p data-testid="error">{$browserState.error?.code ?? ''}</p>
<p data-testid="loading">{String($browserState.loading)}</p>
<ul data-testid="list" {...listProps($browserState)}>
  {#each $browserState.entries as entry (entry.path)}
    <li {...rowProps($browserState, entry)}>
      <span data-testid="name">{entry.name}</span>
      <button data-testid="remove" {...removeProps($browserState, entry)}>remove</button>
    </li>
  {/each}
</ul>
<button type="button" data-testid="load-trash" onclick={() => trash.load()}>load-trash</button>
<ul data-testid="trash">
  {#each $trashState.items as item (item.id)}
    <li>
      <span data-testid="original-path">{item.originalPath}</span>
      <span data-testid="remaining-days">{String(item.remainingDays)}</span>
      <button data-testid="restore" {...restoreProps($trashState, item)}>restore</button>
    </li>
  {/each}
</ul>
