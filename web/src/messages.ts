// 画面に出す文言の表。コアは文言を持たず、状態と誤りをコードで返す。
export const MESSAGES = {
  viewsLabel: '画面',
  searchView: '検索',
  searchLabel: '検索する言葉',
  search: '検索',
  searching: '検索しています',
  hitsLabel: '見つかった箇所',
  found: (count: number): string => `${count} 件見つかりました`,
  notFound: (query: string): string => `「${query}」は見つかりませんでした`,
  textOnly: 'いまは、言葉の一致だけで探しています',
  unprocessed: (count: number): string => `まだ検索できないファイルが ${count} 件あります`,
  unprocessedRest: (count: number): string => `ほか ${count} 件`,
  unknownPlace: '場所は分かりません',
  passageLabel: '該当箇所',
  passageTitle: (name: string, label: string): string => `${name} の${label}`,
  passageLoading: '読み込んでいます',
  passageChanged: '検索した後に、ファイルの内容が変わりました。もう一度検索すると、いまの内容から探します',
  passageMissing: '検索した後に、ファイルが無くなりました',
  passageFailed: 'この箇所を表示できませんでした。原本を保存して確かめられます',
  saveOriginal: '原本を保存',
  close: '閉じる',
  /** まだ検索できない理由のコード → 文言 */
  reasons: {
    pending: 'これから読み取ります',
    timeout: '時間内に読み取れませんでした',
    empty: '文字が見つかりませんでした',
  } as Readonly<Record<string, string>>,
  unknownReason: '読み取れませんでした',
  filesView: 'ファイル',
  trashView: 'ゴミ箱',
  listLabel: 'ファイルの一覧',
  breadcrumbsLabel: 'パンくず',
  root: 'ルート',
  up: '上へ',
  refresh: '更新',
  remove: '削除',
  directory: 'フォルダ',
  trashLabel: 'ゴミ箱の一覧',
  trashEmpty: 'ゴミ箱は空です',
  unlimited: '無期限',
  remaining: (days: number): string => `残り ${days} 日`,
  restore: (path: string): string => `${path} を復元`,
  removed: (name: string): string => `${name} をゴミ箱へ移動しました`,
  restored: (path: string): string => `${path} を復元しました`,
  restoreConflict: (path: string): string => `同じ名前のファイルが在るため復元できません: ${path}`,
  /** 誤りのコード → 文言。表に無いコードは unknownError を出す */
  errors: {
    'not-found': 'フォルダが見つかりません',
    'outside-root': 'この場所は開けません',
    'search-unavailable': 'いまは検索できません',
    'invalid-request': 'この言葉では検索できません',
    network: 'サーバーに接続できません',
    'invalid-response': 'サーバーの応答を読めません',
  } as Readonly<Record<string, string>>,
  unknownError: '失敗しました',
} as const;

export function errorText(code: string | undefined): string {
  if (code === undefined) return '';
  return MESSAGES.errors[code] ?? MESSAGES.unknownError;
}
