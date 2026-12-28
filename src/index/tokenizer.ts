/** 日本語を単語に分ける(ADR-0009 決定2: kuromojin と、同梱の IPADIC) */
import { getTokenizer } from 'kuromojin';
import { packageVersion } from '../support/package-version.js';

export interface Tokenizer {
  /** 検索に使う単語(原形。小文字・NFKC)。順番と重なりを保つ */
  tokens(text: string): readonly string[];
  readonly versions: Readonly<Record<string, string>>;
}

/** 検索の手がかりになる品詞 */
const CONTENT_WORDS: ReadonlySet<string> = new Set(['名詞', '動詞', '形容詞']);
/** 文字か数字を含まない語(記号だけ)は使わない */
const WORD = /[\p{L}\p{N}]/u;

export async function openTokenizer(): Promise<Tokenizer> {
  const tokenizer = await getTokenizer();
  return Object.freeze({
    versions: Object.freeze({ tokenizer: `kuromojin ${packageVersion('kuromojin')}` }),
    tokens(text: string): readonly string[] {
      return tokenizer.tokenizeForSentence(text.normalize('NFKC').toLowerCase()).flatMap((token) => {
        if (!CONTENT_WORDS.has(token.pos)) return [];
        // 辞書に無い語の原形は「*」になる
        const word = token.basic_form === '*' || token.basic_form === undefined ? token.surface_form : token.basic_form;
        return WORD.test(word) ? [word] : [];
      });
    },
  });
}
