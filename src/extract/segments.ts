/** 子プロセスが返した文書を、読む順の「文字列 + 原本内の位置」へ直す(F-002 基準8・29〜33) */
import type { Segment } from '../derived/index.js';
import { toOriginalPoints, toPdfBoxes } from './ocr-boxes.js';
import { pdfLines } from './pdf-lines.js';
import type { RawDocument, RawSheet } from './protocol.js';

/** 位置の取り方。形式(拡張子)ごとに決まる */
export type PositionSource = 'page' | 'slide' | 'sheet' | 'image' | 'order';

/** 座標は 1/100 の細かさで足りる(桁の多い数は、保存する大きさを増やすだけ) */
const rounded = (values: readonly number[]): readonly number[] => values.map((value) => Math.round(value * 100) / 100);

const finite = (values: readonly number[], length: number): boolean => values.length === length && values.every((value) => Number.isFinite(value));

function sheetSegments(sheet: RawSheet, kind: string): Segment[] {
  return sheet.rows.flatMap((cells, index): Segment[] => {
    const filled = cells.flatMap((value, column) => (value.trim() === '' ? [] : [{ value: value.trim(), column }]));
    if (filled.length === 0) return [];
    const values = filled.map((cell) => cell.value).join(' | ');
    const { origin } = sheet;
    if (origin === null) return [{ text: `${sheet.name}: ${values}`, position: null }];
    const row = origin.row + index;
    return [{ text: `${sheet.name} 行${row}: ${values}`, position: { kind, sheet: sheet.name, row, columns: filled.map((cell) => origin.column + cell.column) } }];
  });
}

export function toSegments(document: RawDocument, source: PositionSource, kind: string): Segment[] {
  const segments = ((): Segment[] => {
    switch (source) {
      case 'sheet':
        return document.sheets.flatMap((sheet) => sheetSegments(sheet, kind));
      case 'image':
        return document.lines
          .filter((line) => line.text.trim() !== '')
          .map((line) => {
            const points = line.points !== null && document.turn ? toOriginalPoints(line.points, document.turn) : line.points;
            return { text: line.text, position: points !== null && finite(points, 8) ? { kind, points: rounded(points) } : null };
          });
      case 'page': {
        const blocks = document.raster ? toPdfBoxes(document.blocks, document.raster.frames, document.raster.extents) : document.blocks;
        return pdfLines(blocks, document.pdfPages).map((line) => ({
          text: line.text,
          position: line.page !== null && line.box !== null && finite(line.box, 4) ? { kind, page: line.page, box: rounded(line.box) } : null,
          ...(line.continues ? { continues: true as const } : {}),
        }));
      }
      case 'slide':
        return document.blocks.map((block) => ({ text: block.text, position: block.page === null ? null : { kind, slide: block.page } }));
      case 'order':
        return document.blocks.map((block, index) => ({ text: block.text, position: { kind, index } }));
    }
  })();
  // 構造が取れず、文字だけが在る場合。位置は分からない
  if (segments.length === 0 && document.content.trim() !== '') return [{ text: document.content.trim(), position: null }];
  return segments;
}
