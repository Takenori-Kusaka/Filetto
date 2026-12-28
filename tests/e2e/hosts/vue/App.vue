<script setup lang="ts">
// 利用者のアプリに当たる最小のページ(Vue)。コアのストアをアダプタの useFiletto で包み、
// 状態は包んだストアの state から読み、属性の組は包んだストアの関数の戻り値をそのまま要素へ展開する。
import { createFilettoClient } from '@filetto/core';
import { useFiletto } from '@filetto/vue';

const client = createFilettoClient({ baseUrl: '/filetto' });
const browser = useFiletto(client.createFileBrowser());
const trash = useFiletto(client.createTrash());

void browser.navigate('docs');
</script>

<template>
  <nav data-testid="breadcrumbs">
    <button
      v-for="(crumb, index) in browser.getBreadcrumbs()"
      :key="crumb.path"
      type="button"
      data-testid="crumb"
      v-bind="browser.getBreadcrumbProps(index)"
    >
      {{ crumb.name === '' ? 'root' : crumb.name }}
    </button>
  </nav>
  <button data-testid="up" v-bind="browser.getActionProps('up')">up</button>
  <button type="button" data-testid="go-missing" @click="browser.navigate('nope')">go-missing</button>
  <p data-testid="error">{{ browser.state.error?.code ?? '' }}</p>
  <p data-testid="loading">{{ String(browser.state.loading) }}</p>
  <ul data-testid="list" v-bind="browser.getListProps()">
    <li v-for="entry in browser.state.entries" :key="entry.path" v-bind="browser.getRowProps(entry)">
      <span data-testid="name">{{ entry.name }}</span>
      <button data-testid="remove" v-bind="browser.getRemoveProps(entry)">remove</button>
    </li>
  </ul>
  <button type="button" data-testid="load-trash" @click="trash.load()">load-trash</button>
  <ul data-testid="trash">
    <li v-for="item in trash.state.items" :key="item.id">
      <span data-testid="original-path">{{ item.originalPath }}</span>
      <span data-testid="remaining-days">{{ String(item.remainingDays) }}</span>
      <button data-testid="restore" v-bind="trash.getRestoreProps(item)">restore</button>
    </li>
  </ul>
</template>
