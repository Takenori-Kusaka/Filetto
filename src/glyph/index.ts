/**
 * 字形の置き換えと、紛らわしい文字の検出(F-002 基準13・13-2・13-3・14・15・16)。
 * 置き換えるのは、CP932(Windows-31J)へエンコードできない漢字だけ。CP932 に在る字には触れない。
 */
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Converter } from 'opencc-js';
import { packageVersion } from '../support/package-version.js';

export interface CharCount {
  readonly char: string;
  readonly count: number;
}

export interface GlyphResult {
  readonly text: string;
  /** 置き換えた字(出た順) */
  readonly replaced: readonly { readonly from: string; readonly to: string; readonly count: number }[];
  /** 置き換えの後に残った、CP932 へエンコードできない漢字(出た順) */
  readonly remaining: readonly CharCount[];
}

export interface GlyphNormalizer {
  normalize(text: string): GlyphResult;
  readonly versions: Readonly<Record<string, string>>;
}

export interface ConfusableDetector {
  detect(text: string): readonly CharCount[];
}

/** 追加の対応のファイルを読めない・形が違う */
export class GlyphTableError extends Error {
  constructor(message: string) {
    super(`字形の追加の対応表を読めません: ${message}`);
    this.name = 'GlyphTableError';
  }
}

const EXTRA_TABLE = fileURLToPath(new URL('../../config/glyph/extra.json', import.meta.url));
const CONFUSABLES = fileURLToPath(new URL('../../config/glyph/confusables.txt', import.meta.url));
const HAN = /^(?![々〆〇])\p{Script=Han}$/u;
const HAN_ALL = /(?![々〆〇])\p{Script=Han}/gu;

/** CP932 の文字の一覧。Node.js の Shift_JIS の復号(Windows-31J の拡張を含む)を総当たりして作る */
const CP932: ReadonlySet<string> = (() => {
  const decoder = new TextDecoder('shift_jis');
  const chars = new Set<string>();
  const add = (bytes: number[]): void => {
    const text = decoder.decode(Uint8Array.from(bytes));
    if (!text.includes('\uFFFD') && [...text].length === 1) chars.add(text);
  };
  for (let first = 0; first <= 0xff; first += 1) {
    add([first]);
    if (first < 0x81 || (first > 0x9f && first < 0xe0) || first > 0xfc) continue;
    for (let second = 0x40; second <= 0xfc; second += 1) add([first, second]);
  }
  return chars;
})();

export function isCp932Encodable(char: string): boolean {
  return CP932.has(char);
}

const isMissingHan = (char: string): boolean => HAN.test(char) && !CP932.has(char);

/** 出た順を保って数える */
function countInOrder(chars: Iterable<string>): CharCount[] {
  const counts = new Map<string, number>();
  for (const char of chars) counts.set(char, (counts.get(char) ?? 0) + 1);
  return [...counts].map(([char, count]) => ({ char, count }));
}

function readExtraTable(file: string): ReadonlyMap<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new GlyphTableError(error instanceof Error ? error.message : String(error));
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new GlyphTableError('1 文字 → 1 文字のオブジェクトではありません');
  const table = new Map<string, string>();
  for (const [from, to] of Object.entries(parsed)) {
    if (typeof to !== 'string' || [...from].length !== 1 || [...to].length !== 1) throw new GlyphTableError(`「${from}」の対応が 1 文字 → 1 文字ではありません`);
    if (!isMissingHan(from)) throw new GlyphTableError(`「${from}」は、CP932 に無い漢字ではありません`);
    table.set(from, to);
  }
  return table;
}

export function openGlyphNormalizer(options: { extraTablePath?: string } = {}): GlyphNormalizer {
  const extra = readExtraTable(options.extraTablePath ?? EXTRA_TABLE);
  // 簡体字 → 繁体字 → 日本の新字体
  const toTraditional = Converter({ from: 'cn', to: 't' });
  const toJapanese = Converter({ from: 't', to: 'jp' });
  const known = new Map<string, string>(extra);
  const convert = (char: string): string => {
    const cached = known.get(char);
    if (cached !== undefined) return cached;
    const converted = toJapanese(toTraditional(char));
    // 変換しても CP932 に無い字になるなら、変えずに残す(残った字として記録する)
    const result = CP932.has(converted) ? converted : char;
    known.set(char, result);
    return result;
  };
  const extraEntries = [...extra].map(([from, to]) => from + to).join('');

  return Object.freeze({
    versions: Object.freeze({ glyph: `opencc-js ${packageVersion('opencc-js')}${extraEntries === '' ? '' : ` + ${extraEntries}`}` }),
    normalize(text: string): GlyphResult {
      const replaced: string[] = [];
      const normalized = text.replace(HAN_ALL, (char) => {
        if (CP932.has(char)) return char;
        const to = convert(char);
        if (to !== char) replaced.push(char);
        return to;
      });
      return {
        text: normalized,
        replaced: countInOrder(replaced).map(({ char, count }) => ({ from: char, to: convert(char), count })),
        remaining: countInOrder((normalized.match(HAN_ALL) ?? []).filter(isMissingHan)),
      };
    },
  });
}

/** 一般の句読点・日本語の記号と、マイナス・円記号(書式の制御文字は含めない) */
const JAPANESE_PUNCTUATION = /^[\u2010-\u2027\u2030-\u205e\u3000-\u303f\u2212\u00a5]$/;

/**
 * ふつうの日本語の文書に現れる文字か。紛らわしい文字の一覧に入っていても、検出の対象から除く(基準13-2)。
 * 漢字・ひらがな・カタカナ・ASCII・全角と半角の形と、CP932 に在る記号。CP932 に在るキリル文字・ギリシャ文字は除かない
 */
function isOrdinary(char: string): boolean {
  if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u0000-\u007f\uff00-\uffef]$/u.test(char)) return true;
  // 「—」「〜」「−」は、復号の対応の違いで CP932 の一覧に入らないが、日本語の文書でふつうに使う
  return (CP932.has(char) || JAPANESE_PUNCTUATION.test(char)) && !/^\p{L}$/u.test(char);
}

/** confusables.txt の左の欄(source)のうち、1 文字で、ふつうの日本語の文書に現れないもの */
function readConfusables(file: string): ReadonlySet<string> {
  const sources = new Set<string>();
  for (const line of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const source = line.replace(/#.*$/, '').split(';')[0]?.trim() ?? '';
    if (!/^[0-9A-Fa-f]{4,6}$/.test(source)) continue;
    const char = String.fromCodePoint(Number.parseInt(source, 16));
    if (!isOrdinary(char)) sources.add(char);
  }
  return sources;
}

export function openConfusableDetector(options: { dataPath?: string } = {}): ConfusableDetector {
  const sources = readConfusables(options.dataPath ?? CONFUSABLES);
  return Object.freeze({
    detect(text: string): readonly CharCount[] {
      return countInOrder([...text].filter((char) => sources.has(char)));
    },
  });
}
