/** 候補と付記の「場所」を、位置の値・人に見せる名前・本文の上の範囲で表す(F-003 基準 11・35〜38) */
import type { NoteCode, NoteMessages } from '../config/note-messages.js';
import type { Position } from '../derived/index.js';
import type { Body } from './body.js';

export type Location =
  | {
      readonly status: 'known';
      /** 最初の位置の名前 */
      readonly label: string;
      readonly positions: readonly Position[];
      /** 本文(readText)の上の、positions の指す部分の範囲 */
      readonly range: { readonly start: number; readonly length: number };
    }
  | { readonly status: 'unknown' };

export interface Note {
  readonly code: NoteCode;
  readonly message: string;
  readonly location: Location;
}

const UNKNOWN: Location = { status: 'unknown' };

const labelOf = (position: Position, messages: NoteMessages): string =>
  (messages.positions[position.kind] ?? position.kind).replace(/\{(\w+)(\+1)?\}/g, (whole, field: string, plusOne?: string) => {
    const value = position[field];
    if (value === undefined) return whole;
    return plusOne !== undefined && typeof value === 'number' ? String(value + 1) : String(value);
  });

/** 本文の部分のうち、選ばれて、位置の取れているものの場所 */
function locate(body: Body, messages: NoteMessages, chosen: (span: { readonly text: string; readonly position: Position }) => boolean): Location {
  const spans = body.spans.flatMap(({ position, ...span }) => (position !== null && chosen({ ...span, position }) ? [{ ...span, position }] : []));
  const first = spans[0];
  if (first === undefined) return UNKNOWN;
  const end = spans.reduce((last, span) => Math.max(last, span.to), 0);
  const positions = [...new Map(spans.map(({ position }) => [JSON.stringify(position), position])).values()];
  return { status: 'known', label: labelOf(first.position, messages), positions, range: { start: first.from, length: end - first.from } };
}

/** 一致したチャンクに掛かる部分の場所 */
export function locationOf(body: Body, positions: readonly Position[], messages: NoteMessages): Location {
  const wanted = new Set(positions.map((position) => JSON.stringify(position)));
  return locate(body, messages, ({ position }) => wanted.has(JSON.stringify(position)));
}

/** remaining は、日本語の字へ直せずに残った字 */
export function noteOf(code: NoteCode, name: string, body: Body, remaining: readonly string[], messages: NoteMessages): Note {
  // 読み取れなかった場所は、ファイルの全体としてしか分からない
  const location = code === 'unreadable' ? UNKNOWN : locate(body, messages, ({ text }) => remaining.some((character) => text.includes(character)));
  const where = location.status === 'known' ? `${name} の${location.label}` : name;
  return { code, message: messages.notes[code].replaceAll('{where}', () => where), location };
}
