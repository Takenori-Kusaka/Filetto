import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GlyphTableError, isCp932Encodable, openConfusableDetector, openGlyphNormalizer } from '../../src/glyph/index.js';

/** The 19 glyphs the OCR returned in S0-020, each with its Japanese form. */
const S0_020_PAIRS: readonly (readonly [from: string, to: string])[] = [
  ['值', '値'],
  ['减', '減'],
  ['别', '別'],
  ['单', '単'],
  ['团', '団'],
  ['带', '帯'],
  ['揭', '掲'],
  ['查', '査'],
  ['满', '満'],
  ['笺', '箋'],
  ['简', '簡'],
  ['规', '規'],
  ['证', '証'],
  ['财', '財'],
  ['费', '費'],
  ['资', '資'],
  ['閱', '閲'],
  ['险', '険'],
  ['项', '項'],
];

/** Not in CP932, and no entry in the general conversion table (a surrogate pair). */
const TSUCHI_YOSHI = '\u{20BB7}';
const CYRILLIC_A = '\u0430';
const GREEK_OMICRON = '\u03BF';
const MATH_BOLD_A = '\u{1D400}';
const HEBREW_SAMEKH = '\u05E1';

/** Listed in confusables.txt or not, these belong to ordinary Japanese text and are never reported. */
const ORDINARY_JAPANESE = [...'一正士。・—イエロ01ImＡ々'];

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

/** Every kanji in the double-byte area of CP932, found by decoding all the byte pairs. */
function cp932Kanji(): string[] {
  const decoder = new TextDecoder('shift_jis', { fatal: true });
  const found = new Set<string>();
  for (let lead = 0x81; lead <= 0xfc; lead += 1) {
    if (lead >= 0xa0 && lead <= 0xdf) continue;
    for (let trail = 0x40; trail <= 0xfc; trail += 1) {
      let decoded: string;
      try {
        decoded = decoder.decode(Uint8Array.of(lead, trail));
      } catch {
        continue; // Not an assigned pair.
      }
      if (/^\p{Script=Han}$/u.test(decoded) && !'々〆〇'.includes(decoded)) found.add(decoded);
    }
  }
  return [...found];
}

let tempRoot: string;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-glyph-'));
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function writeTemp(name: string, content: string): string {
  const file = path.join(tempRoot, name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function writeTable(table: Readonly<Record<string, string>>): string {
  return writeTemp('extra.json', JSON.stringify(table));
}

describe('openGlyphNormalizer: conversion to the Japanese forms', () => {
  it.each(S0_020_PAIRS)('F-002/AC-13 converts %s to %s and leaves the surrounding text alone', (from, to) => {
    const result = openGlyphNormalizer().normalize(`契約の${from}を確認する。`);

    expect(result).toEqual({
      text: `契約の${to}を確認する。`,
      replaced: [{ from, to, count: 1 }],
      remaining: [],
    });
  });

  it('F-002/AC-13 lists the replaced glyphs in order of appearance, one entry per glyph with its count', () => {
    const result = openGlyphNormalizer().normalize('查定の项目、調べる前の查読と费用の查証');

    expect(result.text).toBe('査定の項目、調べる前の査読と費用の査証');
    expect(result.replaced).toEqual([
      { from: '查', to: '査', count: 3 },
      { from: '项', to: '項', count: 1 },
      { from: '费', to: '費', count: 1 },
    ]);
    expect(result.remaining).toEqual([]);
  });

  it('F-002/AC-13 reports the version of the conversion table', () => {
    const versions = Object.values(openGlyphNormalizer().versions);

    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) expect(version.trim()).not.toBe('');
  });

  it('F-002/AC-13 normalizes 100,000 characters within 2 seconds', () => {
    const unit = '契約書の项目を確認する。';
    const text = unit.repeat(Math.ceil(100_000 / unit.length)).slice(0, 100_000);
    const normalizer = openGlyphNormalizer();

    const startedAt = performance.now();
    const result = normalizer.normalize(text);
    const elapsed = performance.now() - startedAt;

    expect(result.text).toBe(text.replaceAll('项', '項'));
    expect(elapsed).toBeLessThan(2000);
  });
});

describe('openGlyphNormalizer: characters that must stay', () => {
  it.each([
    ['a sentence in common kanji', '本契約の締結日から三十日以内に、請求書の金額を銀行口座へ振り込む。'],
    ['words a Chinese conversion table would rewrite', '皇后と幹部、干部、台湾、里、表面、発見、理髪、余り、弁当、欠席、芸術'],
    ['old forms that CP932 has', '國立大學の澤田さんと髙橋さんと山﨑さん'],
    ['kana, digits and symbols', 'ひらがな カタカナ ﾊﾝｶｸ ABC abc 012 ０１２ ①②③ ㈱ ～ ー 々 〆 〇 ￥ !?'],
    ['emoji', '完了😀👍🏽です'],
    ['line breaks and tabs', '一行目\n二行目\r\n三行目\t終わり\n'],
    ['an empty string', ''],
  ])('F-002/AC-14 returns the input as it is: %s', (_name, text) => {
    expect(openGlyphNormalizer().normalize(text)).toEqual({ text, replaced: [], remaining: [] });
  });

  it('F-002/AC-14 changes none of the kanji that CP932 has', () => {
    const kanji = cp932Kanji();
    // JIS X 0208 alone has 6,355 kanji: a smaller list means the list itself is broken.
    expect(kanji.length).toBeGreaterThanOrEqual(6355);

    const result = openGlyphNormalizer().normalize(kanji.join(''));

    expect(result.replaced).toEqual([]);
    expect(result.remaining).toEqual([]);
    expect(result.text === kanji.join('')).toBe(true);
  });
});

describe('isCp932Encodable', () => {
  it.each(['あ', '亜', '髙', '﨑', '①', 'A'])('F-002/AC-14 is true for %s', (char) => {
    expect(isCp932Encodable(char)).toBe(true);
  });

  it.each(['项', '简', '😀', '한'])('F-002/AC-14 is false for %s', (char) => {
    expect(isCp932Encodable(char)).toBe(false);
  });

  it('F-002/AC-14 is true for every kanji that CP932 has', () => {
    expect(cp932Kanji().filter((char) => !isCp932Encodable(char))).toEqual([]);
  });
});

describe('openGlyphNormalizer: kanji that remain', () => {
  it('F-002/AC-16 keeps a kanji that neither the table nor CP932 has, and counts it', () => {
    const text = `${TSUCHI_YOSHI}野家と${TSUCHI_YOSHI}田`;

    expect(openGlyphNormalizer().normalize(text)).toEqual({
      text,
      replaced: [],
      remaining: [{ char: TSUCHI_YOSHI, count: 2 }],
    });
  });

  it('F-002/AC-16 keeps the surrogate pair whole next to a replaced glyph', () => {
    const result = openGlyphNormalizer().normalize(`项${TSUCHI_YOSHI}项`);

    expect(result.text).toBe(`項${TSUCHI_YOSHI}項`);
    expect(result.replaced).toEqual([{ from: '项', to: '項', count: 2 }]);
    expect(result.remaining).toEqual([{ char: TSUCHI_YOSHI, count: 1 }]);
  });
});

describe('openGlyphNormalizer: the additional table', () => {
  it('F-002/AC-15 converts a kanji that was added to the table file', () => {
    const extraTablePath = writeTable({ [TSUCHI_YOSHI]: '吉' });

    expect(openGlyphNormalizer({ extraTablePath }).normalize(`${TSUCHI_YOSHI}野家`)).toEqual({
      text: '吉野家',
      replaced: [{ from: TSUCHI_YOSHI, to: '吉', count: 1 }],
      remaining: [],
    });
  });

  it('F-002/AC-15 prefers the additional table to the general conversion', () => {
    const extraTablePath = writeTable({ 项: '頂' });

    const result = openGlyphNormalizer({ extraTablePath }).normalize('项目');

    expect(result.text).toBe('頂目');
    expect(result.replaced).toEqual([{ from: '项', to: '頂', count: 1 }]);
  });

  it('F-002/AC-15 reports the replacement as remaining when CP932 does not have it either', () => {
    const extraTablePath = writeTable({ 项: TSUCHI_YOSHI });

    expect(openGlyphNormalizer({ extraTablePath }).normalize('项目')).toEqual({
      text: `${TSUCHI_YOSHI}目`,
      replaced: [{ from: '项', to: TSUCHI_YOSHI, count: 1 }],
      remaining: [{ char: TSUCHI_YOSHI, count: 1 }],
    });
  });

  it.each([
    ['AC-15', 'is not JSON', '{ "项": '],
    ['AC-15', 'has a value of two characters', JSON.stringify({ 项: '項目' })],
    ['AC-15', 'has a key of two characters', JSON.stringify({ 项目: '項' })],
    ['AC-14', 'has a key that CP932 can encode', JSON.stringify({ 亜: '亞' })],
    ['AC-15', 'has a key that is not a kanji', JSON.stringify({ é: 'e' })],
  ])('F-002/%s throws GlyphTableError when the table file %s', (_criterion, _name, content) => {
    const extraTablePath = writeTemp('broken.json', content);

    expect(() => openGlyphNormalizer({ extraTablePath })).toThrow(GlyphTableError);
  });

  it('F-002/AC-15 throws GlyphTableError when the table file does not exist', () => {
    const extraTablePath = path.join(tempRoot, 'missing.json');

    expect(() => openGlyphNormalizer({ extraTablePath })).toThrow(GlyphTableError);
  });
});

describe('openConfusableDetector', () => {
  it('F-002/AC-13-2 finds the confusable characters in order of appearance with their counts', () => {
    const text = `契約書${GREEK_OMICRON}を${CYRILLIC_A}確認${CYRILLIC_A}しました`;

    expect(openConfusableDetector().detect(text)).toEqual([
      { char: GREEK_OMICRON, count: 1 },
      { char: CYRILLIC_A, count: 2 },
    ]);
  });

  it('F-002/AC-13-2 returns nothing for a text without confusable characters', () => {
    expect(openConfusableDetector().detect('契約書を確認しました')).toEqual([]);
  });

  it('F-002/AC-13-2 finds Cyrillic, Greek and Hebrew letters among ordinary Japanese characters', () => {
    const text = `一、正式な${HEBREW_SAMEKH}ファイル・${CYRILLIC_A}社のIDは01—${GREEK_OMICRON}と${CYRILLIC_A}。`;

    expect(openConfusableDetector().detect(text)).toEqual([
      { char: HEBREW_SAMEKH, count: 1 },
      { char: CYRILLIC_A, count: 2 },
      { char: GREEK_OMICRON, count: 1 },
    ]);
  });

  it.each(ORDINARY_JAPANESE)('F-002/AC-13-2 does not report %s', (char) => {
    expect(openConfusableDetector().detect(char)).toEqual([]);
  });

  it('F-002/AC-13-2 does not report ordinary Japanese characters even when the data file lists them', () => {
    // The bundled data does not list all of these, so list every one here.
    const excluded = [...ORDINARY_JAPANESE, 'く', '〇', '①', '｟', TSUCHI_YOSHI];
    const rows = [...excluded, CYRILLIC_A].map((char) => {
      const hex = (char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
      return `${hex} ;\t0061 ;\tMA\t# ${char}`;
    });
    const dataPath = writeTemp('confusables.txt', `${rows.join('\n')}\n`);

    expect(openConfusableDetector({ dataPath }).detect(`${excluded.join('')}${CYRILLIC_A}`)).toEqual([
      { char: CYRILLIC_A, count: 1 },
    ]);
  });

  it('F-002/AC-13-2 reports nothing for an ordinary Japanese document', () => {
    const memo = fs.readFileSync(path.join(REPO_ROOT, 'docs/spikes/assets/corpus/memo-ja-02.md'), 'utf8');
    expect(memo).not.toBe('');

    expect(openConfusableDetector().detect(memo)).toEqual([]);
  });

  it('F-002/AC-13-2 reads only the single-character sources of the given data file', () => {
    const dataPath = writeTemp(
      'confusables.txt',
      [
        '\uFEFF0430 ;\t0061 ;\tMA\t# CYRILLIC SMALL LETTER A',
        '',
        '# A comment line: 03BF ; 006F ; MA',
        '1D400 ;\t0041 ;\tMA\t# MATHEMATICAL BOLD CAPITAL A',
        '0072 006E ;\t006D ;\tMA\t# A source of two characters',
        '',
      ].join('\n'),
    );

    const found = openConfusableDetector({ dataPath }).detect(`rn${MATH_BOLD_A}${GREEK_OMICRON}${CYRILLIC_A}${MATH_BOLD_A}`);

    expect(found).toEqual([
      { char: MATH_BOLD_A, count: 2 },
      { char: CYRILLIC_A, count: 1 },
    ]);
  });

  it('F-002/AC-13 scans 100,000 characters within 2 seconds', () => {
    const unit = `契約書を確認しました${CYRILLIC_A}`;
    const text = unit.repeat(Math.ceil(100_000 / unit.length)).slice(0, 100_000);
    const detector = openConfusableDetector();

    const startedAt = performance.now();
    const found = detector.detect(text);
    const elapsed = performance.now() - startedAt;

    expect(found).toEqual([{ char: CYRILLIC_A, count: text.split(CYRILLIC_A).length - 1 }]);
    expect(elapsed).toBeLessThan(2000);
  });
});

describe('openGlyphNormalizer: confusable characters', () => {
  it('F-002/AC-13-3 does not replace confusable characters', () => {
    const text = `契約書${GREEK_OMICRON}を${CYRILLIC_A}確認しました`;

    expect(openGlyphNormalizer().normalize(text)).toEqual({ text, replaced: [], remaining: [] });
  });
});
