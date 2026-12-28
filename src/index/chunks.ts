/** 抽出テキストを、検索の単位(チャンク)に切る(F-002 基準18) */
import type { Position, Segment } from '../derived/index.js';

export interface Chunk {
  /** 文書の中の順番(0 始まり) */
  readonly ordinal: number;
  readonly text: string;
  /** このチャンクの文字に掛かる部分の、原本内の位置(読む順) */
  readonly positions: readonly Position[];
}

const JAPANESE_END = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\u30fb\u30fc\uff00-\uffef]$/u;
const JAPANESE_START = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\u30fb\u30fc\uff00-\uffef]/u;

/** 前の部分との間に挟むもの。段落の続きの日本語は、行の折り返しで語が切れているので、そのままつなぐ */
function separator(previous: Segment | undefined, next: Segment): string {
  if (previous === undefined) return '';
  if (next.continues !== true) return '\n';
  return JAPANESE_END.test(previous.text) && JAPANESE_START.test(next.text) ? '' : ' ';
}

export function toChunks(segments: readonly Segment[], options: { readonly characters: number; readonly overlap: number }): readonly Chunk[] {
  const characters: string[] = [];
  /** つないだ文の中の、各部分の範囲(字数で数える) */
  const spans: { readonly from: number; readonly to: number; readonly position: Position | null }[] = [];
  let previous: Segment | undefined;
  for (const segment of segments) {
    if (segment.text.trim() === '') continue;
    characters.push(...separator(previous, segment));
    const from = characters.length;
    for (const char of segment.text) characters.push(char);
    spans.push({ from, to: characters.length, position: segment.position });
    previous = segment;
  }

  const chunks: Chunk[] = [];
  const step = options.characters - options.overlap;
  for (let from = 0; from < characters.length; from += step) {
    const to = Math.min(from + options.characters, characters.length);
    const positions: Position[] = [];
    let last = '';
    for (const span of spans) {
      if (span.to <= from || span.from >= to || span.position === null) continue;
      const key = JSON.stringify(span.position);
      if (key !== last) positions.push(span.position);
      last = key;
    }
    chunks.push({ ordinal: chunks.length, text: characters.slice(from, to).join(''), positions });
    // 残りが、いまのチャンクに丸ごと入っている
    if (to === characters.length) break;
  }
  return chunks;
}
