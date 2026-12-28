<script>
  // 利用者のアプリに当たる最小のページ(Svelte)。コアのストアをアダプタの useFiletto で包み、
  // 状態は包んだストアの state から読み、属性の組は包んだストアの関数の戻り値をそのまま要素へ展開する。
  import { createFilettoClient } from '@filetto/core';
  import { useFiletto } from '@filetto/svelte';

  const client = createFilettoClient({ baseUrl: '/filetto' });
  const browser = useFiletto(client.createFileBrowser());
  const trash = useFiletto(client.createTrash());

  void browser.navigate('docs');
</script>

<nav data-testid="breadcrumbs">
  {#each browser.getBreadcrumbs() as crumb, index (crumb.path)}
    <button type="button" data-testid="crumb" {...browser.getBreadcrumbProps(index)}>{crumb.name === '' ? 'root' : crumb.name}</button>
  {/each}
</nav>
<button data-testid="up" {...browser.getActionProps('up')}>up</button>
<button type="button" data-testid="go-missing" onclick={() => browser.navigate('nope')}>go-missing</button>
<p data-testid="error">{browser.state.error?.code ?? ''}</p>
<p data-testid="loading">{String(browser.state.loading)}</p>
<ul data-testid="list" {...browser.getListProps()}>
  {#each browser.state.entries as entry (entry.path)}
    <li {...browser.getRowProps(entry)}>
      <span data-testid="name">{entry.name}</span>
      <button data-testid="remove" {...browser.getRemoveProps(entry)}>remove</button>
    </li>
  {/each}
</ul>
<button type="button" data-testid="load-trash" onclick={() => trash.load()}>load-trash</button>
<ul data-testid="trash">
  {#each trash.state.items as item (item.id)}
    <li>
      <span data-testid="original-path">{item.originalPath}</span>
      <span data-testid="remaining-days">{String(item.remainingDays)}</span>
      <button data-testid="restore" {...trash.getRestoreProps(item)}>restore</button>
    </li>
  {/each}
</ul>
