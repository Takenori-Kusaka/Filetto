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

export function cutAtWords(text: string, query: string): readonly Part[] {
  const words = [...WORDS.segment(plain(query))].filter(({ isWordLike, segment }) => isWordLike === true && !PARTICLE.test(segment)).map(({ segment }) => segment);
  const characters = [...CHARACTERS.segment(text)].map(({ segment }) => segment);
  // 揃えると字数が変わることがあるので、揃えた後の位置から、元の字を引けるようにする
  const origins = characters.flatMap((character, index) => Array.from({ length: plain(character).length }, () => index));
  const whole = characters.map(plain).join('');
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
