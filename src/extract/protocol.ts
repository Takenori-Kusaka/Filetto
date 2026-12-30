/** サーバーと、抽出の子プロセスの間でやり取りする形。Xberg の型を、この外へ出さない */

/** 画像の読み方。auto は向きを自動で直す(画像でない形式は常にこれ)、as-is は回さない、mirrored は左右を入れ替えて回さない */
export type ImageReading = 'auto' | 'as-is' | 'mirrored';

export interface ExtractRequest {
  readonly id: number;
  /** ファイルの名前(形式の判定に使う拡張子だけが意味を持つ) */
  readonly name: string;
  readonly content: Uint8Array;
  readonly reading: ImageReading;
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
  /** 文字の読み取りの確かさ(0〜1) */
  readonly confidence?: number;
}

/** ページの大きさ(PDF の座標。向きの指定を当てる前) */
export interface PageFrame {
  readonly page: number;
  readonly originX: number;
  readonly originY: number;
  readonly width: number;
  readonly height: number;
}

/** OCR の 1 行の、上端と下端(画素。原点は左上) */
export interface OcrExtent {
  readonly page: number;
  readonly top: number;
  readonly bottom: number;
}

/** 画像の向きを直してから OCR で読んだときの、直す前の向き。degrees は、正しい向きから時計回りに回っていた角度 */
export interface ImageTurn {
  readonly degrees: number;
  /** 向きを直した後の画像の大きさ(画素) */
  readonly width: number;
  readonly height: number;
}

export interface RawDocument {
  readonly content: string;
  readonly usedOcr: boolean;
  readonly blocks: readonly RawBlock[];
  readonly sheets: readonly RawSheet[];
  readonly lines: readonly RawLine[];
  /** 向きを直して読んだ画像だけが持つ。在るとき、lines の points は、直した後の画像の画素 */
  readonly turn?: ImageTurn | null;
  /** 左右を入れ替えて読んだときの、画像の幅。在るとき、lines の points は、入れ替えた後の画像の画素 */
  readonly mirroredWidth?: number;
  /** PDF の文字の座標。テキスト層の無いページは items が空。読めなければ全体が空 */
  readonly pdfPages: readonly RawPdfPage[];
  /** 文書の全体を OCR で読んだ PDF だけが持つ。在るとき、blocks の box は画像の画素(原点は左下) */
  readonly raster?: { readonly frames: readonly PageFrame[]; readonly extents: readonly OcrExtent[] } | null;
}

export type ExtractResponse =
  | { readonly id: number; readonly ok: true; readonly document: RawDocument }
  | { readonly id: number; readonly ok: false; readonly message: string };
