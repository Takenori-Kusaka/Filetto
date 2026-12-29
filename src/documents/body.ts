/** 抽出テキストの全体の本文。検索の応答の範囲(位置の指す部分)も、この本文の上の場所で表す */
import type { Position, Segment } from '../derived/index.js';
import { separator } from '../index/index.js';

export interface Body {
  /** 字(コードポイント)ごとに分けた本文 */
  readonly characters: readonly string[];
  /** 部分ごとの範囲(字数で数える。to は含まない) */
  readonly spans: readonly { readonly from: number; readonly to: number; readonly text: string; readonly position: Position | null }[];
}

export function toBody(segments: readonly Segment[]): Body {
  const characters: string[] = [];
  const append = (text: string): void => {
    for (const character of text) characters.push(character);
  };
  let previous: Segment | undefined;
  const spans = segments.map((segment) => {
    append(separator(previous, segment));
    const from = characters.length;
    append(segment.text);
    previous = segment;
    return { from, to: characters.length, text: segment.text, position: segment.position };
  });
  return { characters, spans };
}
