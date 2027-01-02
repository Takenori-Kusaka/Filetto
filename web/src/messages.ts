// 画面に出す文言の表。コアは文言を持たず、状態と誤りをコードで返す。
export const MESSAGES = {
  searchLabel: '検索する言葉',
  search: '検索',
  searching: '検索しています',
  hitsLabel: '見つかった箇所',
  found: (documents: number, places: number): string => `${documents} つの文書、${places} か所`,
  words: '言葉が一致',
  meaning: '近い内容',
  weak: 'ぴったりの文書は見つかりません。近い内容を表示しています',
  waiting: (count: number): string => `${count} 件を検索できるように準備しています`,
  starting: '検索できるように準備しています',
  caughtUp: '検索の準備が終わりました',
  searchAgain: '検索し直す',
  unreadable: (reason: string): string => `検索できません: ${reason}`,
  notFound: (query: string): string => `「${query}」は見つかりませんでした`,
  preparing: '文書を読み込む準備をしています。少し待ってから、もう一度検索してください',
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
  enlarge: '大きく表示',
  /** まだ検索できない理由のコード → 文言 */
  reasons: {
    pending: 'これから読み取ります',
    timeout: '時間内に読み取れませんでした',
    empty: '文字が見つかりませんでした',
    unsupported: '中身を検索できない種類のファイルです',
  } as Readonly<Record<string, string>>,
  unknownReason: '読み取れませんでした',
  unlimited: '無期限',
  remaining: (days: number): string => `残り ${days} 日`,
  restore: (path: string): string => `${path} を復元`,
  restored: (path: string): string => `${path} を復元しました`,
  restoredMany: (count: number): string => `${count} 個の項目を復元しました`,
  noPlace: (place: string): string => `「${place}」は見つかりません`,
  restoreConflict: (path: string): string => `同じ名前のファイルが在るため復元できません: ${path}`,
  /** 誤りのコード → 文言。表に無いコードは unknownError を出す */
  errors: {
    'not-found': '見つかりません',
    'outside-root': 'この場所は開けません',
    'search-unavailable': 'いまは検索できません',
    conflict: '同じ名前の項目が在ります',
    'invalid-name': 'この名前は使えません(使えない文字: \\ / : * ? " < > |)',
    'into-itself': '自分の中へは入れられません',
    'too-large': 'ファイルが大きすぎます',
    'not-a-file': 'ファイルではありません',
    'not-a-directory': 'フォルダーではありません',
    network: 'サーバーに接続できません',
    'invalid-response': 'サーバーの応答を読めません',
  } as Readonly<Record<string, string>>,
  unknownError: '失敗しました',
} as const;

/** 読み取れなかった理由 */
export const reasonText = (reason: string | undefined): string => MESSAGES.reasons[reason ?? ''] ?? MESSAGES.unknownReason;

/** 検索の誤り。同じコードでも、検索では言い方が違う */
export const searchErrorText = (code: string | undefined): string => (code === 'invalid-request' ? 'この言葉では検索できません' : errorText(code));

export function errorText(code: string | undefined): string {
  if (code === undefined) return '';
  return MESSAGES.errors[code] ?? MESSAGES.unknownError;
}
