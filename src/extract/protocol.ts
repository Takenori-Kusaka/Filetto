/** サーバーと、抽出の子プロセスの間でやり取りする形。Xberg の型を、この外へ出さない */

export interface ExtractRequest {
  readonly id: number;
  /** ファイルの名前(形式の判定に使う拡張子だけが意味を持つ) */
  readonly name: string;
  readonly content: Uint8Array;
}

/** 読む順のひとまとまり(段落・見出し・表など) */
export interface RawBlock {
  readonly text: string;
  readonly page: number | null;
  /** x0, y0, x1, y1 */
  readonly box: readonly number[] | null;
  /** 表(行が 1 行ずつの意味を持つ) */
  readonly table: boolean;
}

/** PDF の 1 ページの、文字のかたまりとその箱(x0, y0, x1, y1。原点は左下) */
export interface RawPdfPage {
  readonly page: number;
  readonly items: readonly { readonly text: string; readonly box: readonly [number, number, number, number] }[];
}

/** 1 枚のシートの格子。origin は、格子の左上の実際の行・列(1 始まり)。分からなければ null */
export interface RawSheet {
  readonly name: string;
  readonly rows: readonly (readonly string[])[];
  readonly origin: { readonly row: number; readonly column: number } | null;
}

/** OCR が読んだ 1 行。points は x, y が 4 組 */
export interface RawLine {
  readonly text: string;
  readonly points: readonly number[] | null;
}

export interface RawDocument {
  readonly content: string;
  readonly usedOcr: boolean;
  readonly blocks: readonly RawBlock[];
  readonly sheets: readonly RawSheet[];
  readonly lines: readonly RawLine[];
  /** PDF の文字の座標。テキスト層の無いページは items が空。読めなければ全体が空 */
  readonly pdfPages: readonly RawPdfPage[];
}

export type ExtractResponse =
  | { readonly id: number; readonly ok: true; readonly document: RawDocument }
  | { readonly id: number; readonly ok: false; readonly message: string };
