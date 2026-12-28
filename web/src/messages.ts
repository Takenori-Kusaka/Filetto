// 画面に出す文言の表。コアは文言を持たず、状態と誤りをコードで返す。
export const MESSAGES = {
  viewsLabel: '画面',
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
    network: 'サーバーに接続できません',
    'invalid-response': 'サーバーの応答を読めません',
  } as Readonly<Record<string, string>>,
  unknownError: '失敗しました',
} as const;

export function errorText(code: string | undefined): string {
  if (code === undefined) return '';
  return MESSAGES.errors[code] ?? MESSAGES.unknownError;
}
