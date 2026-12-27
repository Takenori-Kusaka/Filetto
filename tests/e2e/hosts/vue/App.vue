<script setup lang="ts">
// 利用者のアプリに当たる最小のページ(Vue)。アダプタの公開の形(useFilettoStore)だけを使い、
// 操作と属性の組は、コアのストアを直接呼ぶ。
import { createFilettoClient } from '@filetto/core';
import { useFilettoStore } from '@filetto/vue';

const client = createFilettoClient({ baseUrl: '/filetto' });
const browser = client.createFileBrowser();
const trash = client.createTrash();

const state = useFilettoStore(browser);
const trashState = useFilettoStore(trash);

// Vue は、v-bind で渡したキー onXxx の Xxx をハイフンでつないだ名前(onKeyDown は key-down)の出来事として登録する。
// コアの属性の組のキー(onKeyDown・onDoubleClick)を、Vue が DOM の出来事として登録する名前へ読み替える。
const LISTENERS: Readonly<Record<string, string>> = { onKeyDown: 'onKeydown', onDoubleClick: 'onDblclick' };
function forVue(props: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(props).map(([key, value]) => [LISTENERS[key] ?? key, value]));
}

void browser.navigate('docs');
</script>

<template>
  <nav data-testid="breadcrumbs">
    <button
      v-for="(crumb, index) in browser.getBreadcrumbs()"
      :key="crumb.path"
      type="button"
      data-testid="crumb"
      v-bind="forVue(browser.getBreadcrumbProps(index))"
    >
      {{ crumb.name === '' ? 'root' : crumb.name }}
    </button>
  </nav>
  <button data-testid="up" v-bind="forVue(browser.getActionProps('up'))">up</button>
  <button type="button" data-testid="go-missing" @click="browser.navigate('nope')">go-missing</button>
  <p data-testid="error">{{ state.error?.code ?? '' }}</p>
  <p data-testid="loading">{{ String(state.loading) }}</p>
  <ul data-testid="list" v-bind="forVue(browser.getListProps())">
    <li v-for="entry in state.entries" :key="entry.path" v-bind="forVue(browser.getRowProps(entry))">
      <span data-testid="name">{{ entry.name }}</span>
      <button data-testid="remove" v-bind="forVue(browser.getRemoveProps(entry))">remove</button>
    </li>
  </ul>
  <button type="button" data-testid="load-trash" @click="trash.load()">load-trash</button>
  <ul data-testid="trash">
    <li v-for="item in trashState.items" :key="item.id">
      <span data-testid="original-path">{{ item.originalPath }}</span>
      <span data-testid="remaining-days">{{ String(item.remainingDays) }}</span>
      <button data-testid="restore" v-bind="forVue(trash.getRestoreProps(item))">restore</button>
    </li>
  </ul>
</template>
