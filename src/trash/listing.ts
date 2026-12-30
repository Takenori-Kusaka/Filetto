import type { Retention } from '../config/retention.js';
import type { TrashItem } from './trash.js';

/** ゴミ箱の一覧の、外へ返す形(REST API と MCP で同じ) */
export interface TrashListing {
  readonly retention: 'days' | 'unlimited';
  /** 保持期間の日数。無期限の間は null */
  readonly retentionDays: number | null;
  readonly items: readonly (TrashItem & { readonly remainingDays: number | null })[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 完全削除までの残日数(端数は切り上げ。期限を過ぎた項目は 0)。無期限の間は null */
function remainingDaysOf(deletedAt: string, retention: Retention, now: Date): number | null {
  if (retention.kind === 'unlimited') return null;
  const remaining = Date.parse(deletedAt) + retention.days * DAY_MS - now.getTime();
  return Math.max(0, Math.ceil(remaining / DAY_MS));
}

/** 項目へ残日数を付けた一覧を作る。読むだけで、項目を消さない */
export function describeTrash(items: readonly TrashItem[], retention: Retention, now: Date): TrashListing {
  return {
    retention: retention.kind,
    retentionDays: retention.kind === 'days' ? retention.days : null,
    items: items.map((item) => ({
      id: item.id,
      originalPath: item.originalPath,
      deletedAt: item.deletedAt,
      size: item.size,
      ...(item.kind === undefined ? {} : { kind: item.kind }),
      remainingDays: remainingDaysOf(item.deletedAt, retention, now),
    })),
  };
}
