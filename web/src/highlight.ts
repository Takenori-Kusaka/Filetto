// 検索語の言葉を、抜粋の中で強調するための切り分け。分け方はブラウザの Intl.Segmenter に任せる
// shortcut: サーバーの分け方(kuromoji)とは、語の切れ目が違うことがある。ずれが気になったら、一致した言葉をサーバーが返す形にする
const WORDS = new Intl.Segmenter('ja', { granularity: 'word' });
/** 半角の「ﾃﾞ」のように、濁点の分かれた字も 1 字として扱う */
const CHARACTERS = new Intl.Segmenter('ja', { granularity: 'grapheme' });
/** どの文にも在る助詞。強調しない */
const PARTICLE = /^(?:[のはがをにへとでもやかね]|から|まで|より|など|では|には|とは|での|への)$/;

export interface Part {
  readonly text: string;
  readonly isWord: boolean;
}

/** 全角と半角、大文字と小文字の違いを無くす */
const plain = (text: string): string => text.normalize('NFKC').toLowerCase();

const wordsOf = (query: string): readonly string[] =>
  [...WORDS.segment(plain(query))].filter(({ isWordLike, segment }) => isWordLike === true && !PARTICLE.test(segment)).map(({ segment }) => segment);

/** 揃えると字数が変わることがあるので、揃えた後の位置から、元の字を引けるようにする */
function layOut(text: string): { readonly characters: readonly string[]; readonly origins: readonly number[]; readonly whole: string } {
  const characters = [...CHARACTERS.segment(text)].map(({ segment }) => segment);
  const origins = characters.flatMap((character, index) => Array.from({ length: plain(character).length }, () => index));
  return { characters, origins, whole: characters.map(plain).join('') };
}

/** 一覧の文章は 4 行で切れるので、検索語が先頭からこの字数より後ろに在れば、手前を省く */
const HEAD = 60;
/** 省くときに、検索語の手前に残す字数 */
const LEAD = 20;

/** 検索語の見える所から始まる文章。そのまま在る箇所を、分けた言葉より優先する */
export function excerptOf(text: string, query: string): string {
  const { characters, origins, whole } = layOut(text);
  const phrase = plain(query).trim();
  for (const terms of [[phrase], phrase.split(/\s+/), wordsOf(query)]) {
    const [first] = terms.filter((term) => term !== '' && whole.includes(term)).map((term) => ({ at: whole.indexOf(term), term })).sort((a, b) => a.at - b.at);
    if (first === undefined) continue;
    const from = origins[first.at] ?? 0;
    const length = (origins[first.at + first.term.length - 1] ?? from) - from + 1;
    return from < HEAD ? text : `…${characters.slice(from - Math.max(0, Math.min(LEAD, HEAD - 1 - length))).join('')}`;
  }
  return text;
}

export function cutAtWords(text: string, query: string): readonly Part[] {
  const words = wordsOf(query);
  const { characters, origins, whole } = layOut(text);
  const marked = new Set<number>();
  for (const word of words) {
    for (let at = whole.indexOf(word); at >= 0; at = whole.indexOf(word, at + word.length)) for (let next = at; next < at + word.length; next += 1) marked.add(origins[next] ?? -1);
  }
  const parts: Part[] = [];
  for (const [index, character] of characters.entries()) {
    const isWord = marked.has(index);
    const last = parts.at(-1);
    if (last?.isWord === isWord) parts[parts.length - 1] = { text: last.text + character, isWord };
    else parts.push({ text: character, isWord });
  }
  return parts;
}
