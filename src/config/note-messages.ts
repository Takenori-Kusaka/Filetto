/** 付記文言表(F-003)。付記と位置の、人に見せる文言。同梱の表を、環境変数で指した JSON に差し替えられる */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ENV_NOTE_MESSAGES_PATH = 'FILETTO_NOTE_MESSAGES_PATH';

export type NoteCode = 'unreadable' | 'glyph-remaining';

export interface NoteMessages {
  /** {where} が、ファイル名(と位置の名前)に差し替わる */
  readonly notes: Readonly<Record<NoteCode, string>>;
  /** 位置の種類 → 名前の文言。{欄の名前} が欄の値に、{欄の名前+1} が 1 を足した値に差し替わる */
  readonly positions: Readonly<Record<string, string>>;
}

/** 読めない表、または足りない項目 */
export class NoteMessagesError extends Error {
  constructor(reason: string) {
    super(`付記文言表を使えません(環境変数 ${ENV_NOTE_MESSAGES_PATH}): ${reason}`);
    this.name = 'NoteMessagesError';
  }
}

const CODES: readonly NoteCode[] = ['unreadable', 'glyph-remaining'];
const BUNDLED = fileURLToPath(new URL('../../config/note-messages.json', import.meta.url));

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function loadNoteMessages(env: Readonly<Record<string, string | undefined>>): NoteMessages {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(env[ENV_NOTE_MESSAGES_PATH] || BUNDLED, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new NoteMessagesError(error instanceof SyntaxError ? 'JSON として読めません' : 'ファイルを読めません');
  }
  const table = isObject(parsed) ? parsed : {};
  const notes = isObject(table['notes']) ? table['notes'] : {};
  for (const code of CODES) {
    const message = notes[code];
    if (typeof message !== 'string' || message.trim() === '') throw new NoteMessagesError(`notes の ${code} がありません`);
    if (!message.includes('{where}')) throw new NoteMessagesError(`notes の ${code} に {where} がありません`);
  }
  const positions = Object.entries(isObject(table['positions']) ? table['positions'] : {});
  const broken = positions.find(([, label]) => typeof label !== 'string' || label.trim() === '');
  if (broken !== undefined) throw new NoteMessagesError(`positions の ${broken[0]} が文字列ではありません`);
  return { notes: notes as Record<NoteCode, string>, positions: Object.fromEntries(positions) as Record<string, string> };
}
