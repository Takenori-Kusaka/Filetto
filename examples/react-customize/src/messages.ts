// コアは文言を持たず、状態と誤りをコードで返す。画面に出す文言の表は、利用者のアプリが持つ。
export type Locale = 'ja' | 'en';

export interface Messages {
  readonly up: string;
  readonly remove: string;
  readonly root: string;
  readonly goMissing: string;
  readonly appButton: string;
  readonly toggles: Readonly<Record<string, string>>;
  /** 誤りのコード → 文言。表に無いコードは unknown の文言を出す */
  readonly errors: Readonly<Record<string, string>>;
  readonly unknownError: string;
}

export const MESSAGES: Readonly<Record<Locale, Messages>> = {
  ja: {
    up: '上へ',
    remove: '削除',
    root: 'ルート',
    goMissing: '無いフォルダへ移動する',
    appButton: 'アプリのボタン',
    toggles: { theme: 'テーマ', stripes: '縞', cards: 'カード', breadcrumbs: 'パンくずを消す', 'app-button': 'ボタンを足す', locale: 'English', tailwind: 'Tailwind' },
    errors: { 'not-found': '見つかりません', conflict: '同じ名前のものが在ります', network: '接続できません' },
    unknownError: '失敗しました',
  },
  en: {
    up: 'Up',
    remove: 'Delete',
    root: 'Root',
    goMissing: 'Go to a missing folder',
    appButton: 'App button',
    toggles: { theme: 'Theme', stripes: 'Stripes', cards: 'Cards', breadcrumbs: 'Hide breadcrumbs', 'app-button': 'Add a button', locale: '日本語', tailwind: 'Tailwind' },
    errors: { 'not-found': 'Not found', conflict: 'The name is already taken', network: 'Cannot connect' },
    unknownError: 'Failed',
  },
};

export function errorText(messages: Messages, code: string | undefined): string {
  if (code === undefined) return '';
  return messages.errors[code] ?? messages.unknownError;
}
