/**
 * PDF の段落を行に分け、行ごとの矩形を求める(F-002 基準30・32。ADR-0010)。
 * 文字は Xberg が抽出したものを使い、座標は pdf.js が返した文字のかたまりと照らし合わせて補う。
 */
import type { RawBlock, RawPdfPage } from './protocol.js';

export interface PdfLine {
  readonly text: string;
  readonly page: number | null;
  /** x0, y0, x1, y1(PDF の座標。原点は左下)。照らし合わせられなければ null */
  readonly box: readonly number[] | null;
  /** 直前の行と同じ段落の続き */
  readonly continues: boolean;
}

type Box = readonly [number, number, number, number];

interface Glyph {
  readonly box: Box;
  /** 縦書きの文字のかたまりに属する */
  readonly vertical: boolean;
}

/** 1 ページの文字を、空白を除き 1 字ずつの箱を付けて並べたもの */
interface PageText {
  readonly chars: string;
  readonly glyphs: readonly Glyph[];
  readonly used: Uint8Array;
}

interface Run {
  /** 照らし合わせる側の始まり */
  readonly at: number;
  /** ページの文字の並びの中の始まり */
  readonly start: number;
  readonly length: number;
}

interface Row {
  readonly text: string;
  readonly box: Box | null;
}

/** 一致した文字がこの割合に満たない行は、位置なしにする(ADR-0010 決定3) */
const MINIMUM_MATCH = 0.5;
/** これより短い断片は、離れた場所の同じ字に当たりやすいので使わない(行の全体がそれより短いときを除く) */
const MINIMUM_RUN = 3;
/** 離れた行へ移るときに要る断片の長さ。短い断片は、別の場所の同じ字とみなして使わない */
const MINIMUM_JUMP = 5;
/** 続きの行とみなす、行の間のすき間(行の高さの倍数) */
const MAXIMUM_ROW_GAP = 3;

/** 照らし合わせのための形。字の幅・合字の違いをそろえ、空白を除く */
const comparable = (char: string): string => char.normalize('NFKC').replace(/\s+/g, '');

function pageText(page: RawPdfPage): PageText {
  let chars = '';
  const glyphs: Glyph[] = [];
  for (const item of page.items) {
    const source = [...item.text];
    const [x0, y0, x1, y1] = item.box;
    const vertical = source.length > 1 && y1 - y0 > x1 - x0;
    source.forEach((char, index) => {
      const from = index / source.length;
      const to = (index + 1) / source.length;
      const box: Box = vertical ? [x0, y1 - (y1 - y0) * to, x1, y1 - (y1 - y0) * from] : [x0 + (x1 - x0) * from, y0, x0 + (x1 - x0) * to, y1];
      const text = comparable(char);
      chars += text;
      for (let unit = 0; unit < text.length; unit += 1) glyphs.push({ box, vertical });
    });
  }
  return { chars, glyphs, used: new Uint8Array(chars.length) };
}

/** query の at の位置から始まる、まだ使っていない最も長い一致 */
function longestRun(page: PageText, query: string, at: number): Run | null {
  let best: Run | null = null;
  for (let start = page.chars.indexOf(query.charAt(at)); start >= 0; start = page.chars.indexOf(query.charAt(at), start + 1)) {
    let length = 0;
    while (at + length < query.length && start + length < page.chars.length && page.used[start + length] === 0 && page.chars[start + length] === query[at + length]) length += 1;
    if (length > (best?.length ?? 0)) best = { at, start, length };
  }
  return best;
}

const union = (a: Box, b: Box): Box => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

/** 同じ行に並ぶか。横書きは高さ、縦書きは幅の重なりで見る */
function sameRow(row: Box, glyph: Glyph): boolean {
  const [low, high] = glyph.vertical ? ([0, 2] as const) : ([1, 3] as const);
  return Math.min(row[high], glyph.box[high]) > Math.max(row[low], glyph.box[low]);
}

/** 行から離れているか。行の高さ(縦書きは幅)の数倍より遠ければ、続きの行ではない */
function farFrom(row: Box, glyph: Glyph): boolean {
  const [low, high] = glyph.vertical ? ([0, 2] as const) : ([1, 3] as const);
  const gap = Math.max(row[low] - glyph.box[high], glyph.box[low] - row[high]);
  return gap > (row[high] - row[low]) * MAXIMUM_ROW_GAP;
}

/**
 * 1 続きの文字列を、原本の行に分けて位置を付ける。
 * 抽出の結果が段落を 1 行につないでいても、文字の座標が次の行へ移った所で分ける
 */
function rowsOf(page: PageText, text: string): Row[] {
  const source = [...text];
  /** 照らし合わせる文字が、元の何文字目か */
  const origin: number[] = [];
  let query = '';
  source.forEach((char, index) => {
    const unit = comparable(char);
    query += unit;
    for (let count = 0; count < unit.length; count += 1) origin.push(index);
  });

  const rows: { from: number; units: number; matched: number; box: Box | null }[] = [{ from: 0, units: 0, matched: 0, box: null }];
  const current = (): (typeof rows)[number] => rows[rows.length - 1] as (typeof rows)[number];
  for (let at = 0; at < query.length; ) {
    const run = longestRun(page, query, at);
    const first = run === null ? undefined : page.glyphs[run.start];
    const { box: rowBox } = current();
    const tooShort = run !== null && run.length < MINIMUM_RUN && run.length < query.length;
    const jumps = run !== null && first !== undefined && rowBox !== null && !sameRow(rowBox, first) && run.length < MINIMUM_JUMP && run.length < query.length - at;
    if (run === null || tooShort || jumps) {
      current().units += 1;
      at += 1;
      continue;
    }
    page.used.fill(1, run.start, run.start + run.length);
    for (let offset = 0; offset < run.length; offset += 1) {
      const glyph = page.glyphs[run.start + offset] as Glyph;
      const row = current();
      if (row.box !== null && !sameRow(row.box, glyph) && farFrom(row.box, glyph) && run.length - offset < MINIMUM_RUN) {
        // 並びの末尾の短い断片が、離れた場所の字に当たっただけ
        row.units += run.length - offset;
        break;
      }
      if (row.box !== null && !sameRow(row.box, glyph)) rows.push({ from: origin[at + offset] ?? 0, units: 1, matched: 1, box: glyph.box });
      else {
        row.units += 1;
        row.matched += 1;
        row.box = row.box === null ? glyph.box : union(row.box, glyph.box);
      }
    }
    at += run.length;
  }
  return rows
    .map((row, index) => ({
      text: source.slice(row.from, rows[index + 1]?.from).join('').trim(),
      box: row.box !== null && row.matched / row.units >= MINIMUM_MATCH ? row.box : null,
    }))
    .filter((row) => row.text !== '');
}

const JAPANESE = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303f\\u30fb\\u30fc\\uff00-\\uffef';
const JAPANESE_CHAR = new RegExp(`[${JAPANESE}]`, 'gu');
const SPACED_PAIR = new RegExp(`(?<=[${JAPANESE}]) (?=[${JAPANESE}])`, 'gu');
/** 日本語の字の隣の空白と、1 字ずつに分かれた英数字(「2 0 2 6」)の間の空白 */
const REMOVABLE_SPACE = new RegExp(`(?<=[${JAPANESE}]) (?=\\S)|(?<=\\S) (?=[${JAPANESE}])|(?<=(?:^|\\s)\\S) (?=\\S(?:\\s|$))`, 'gmu');
/** 日本語の字の数に対する、字の間の空白の割合。これを超える文書は、1 字ずつ空白で区切られているとみなす */
const SPACED_RATIO = 0.5;

/** 1 字ずつ空白で区切られた文書なら、日本語の字の隣の空白を詰める。ふつうの文書は変えない */
export function closeSpacing(blocks: readonly RawBlock[]): readonly RawBlock[] {
  const count = (pattern: RegExp): number => blocks.reduce((sum, block) => sum + (block.text.match(pattern)?.length ?? 0), 0);
  const characters = count(JAPANESE_CHAR);
  if (characters === 0 || count(SPACED_PAIR) / characters <= SPACED_RATIO) return blocks;
  return blocks.map((block) => ({ ...block, text: block.text.replace(REMOVABLE_SPACE, '') }));
}

/**
 * 文字の座標が在るページの段落は、行に分ける。
 * 座標の無いページ(OCR で読んだページ)の段落と、どの行も照らし合わせられず段落の矩形だけが在る段落は、段落のまま使う
 */
export function pdfLines(blocks: readonly RawBlock[], pages: readonly RawPdfPage[]): PdfLine[] {
  const texts = new Map(pages.filter((page) => page.items.length > 0).map((page) => [page.page, pageText(page)]));
  return closeSpacing(blocks).flatMap((block): PdfLine[] => {
    const page = block.page === null ? undefined : texts.get(block.page);
    const whole: PdfLine = { text: block.text, page: block.page, box: block.box, continues: false };
    if (page === undefined) return [whole];
    const lines = block.text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .flatMap((line) => rowsOf(page, line))
      .map((row, index) => ({ text: row.text, page: block.page, box: row.box, continues: index > 0 && !block.table }));
    return block.box !== null && lines.every((line) => line.box === null) ? [whole] : lines;
  });
}
