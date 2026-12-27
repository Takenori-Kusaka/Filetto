<script>
  // 利用者のアプリに当たる最小のページ(Svelte)。アダプタの公開の形(toReadable・toSvelteProps)だけを使い、
  // 操作と属性の組は、コアのストアを直接呼ぶ。コアの属性の組は、アダプタの toSvelteProps を通してから要素へ展開する。
  import { createFilettoClient } from '@filetto/core';
  import { toReadable, toSvelteProps } from '@filetto/svelte';

  const client = createFilettoClient({ baseUrl: '/filetto' });
  const browser = client.createFileBrowser();
  const trash = client.createTrash();

  const browserState = toReadable(browser);
  const trashState = toReadable(trash);

  // 第 1 引数の状態は使わない。式の中で $browserState・$trashState を読ませ、状態が変わるたびに
  // 属性の組を取り直させるために受け取る(Svelte は、式が読んだ値が変わったときだけ、その式を評価し直す)。
  const crumbs = (_state) => browser.getBreadcrumbs();
  const crumbProps = (_state, index) => toSvelteProps(browser.getBreadcrumbProps(index));
  const actionProps = (_state, action) => toSvelteProps(browser.getActionProps(action));
  const listProps = (_state) => toSvelteProps(browser.getListProps());
  const rowProps = (_state, entry) => toSvelteProps(browser.getRowProps(entry));
  const removeProps = (_state, entry) => toSvelteProps(browser.getRemoveProps(entry));
  const restoreProps = (_state, item) => toSvelteProps(trash.getRestoreProps(item));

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
