// 画面に出す文言の表。コアは文言を持たず、状態と誤りをコードで返す。
export const MESSAGES = {
  listLabel: 'ファイルの一覧',
  breadcrumbsLabel: 'パンくず',
  root: 'ルート',
  up: '上へ',
  refresh: '更新',
  directory: 'フォルダ',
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
