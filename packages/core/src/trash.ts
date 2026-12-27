import type { components } from './api-types.js';
import { ERROR_INVALID_RESPONSE } from './client.js';
import type { ApiCall, FilettoError } from './client.js';
import type { ActionProps } from './file-browser.js';
import { createStore } from './store.js';

/**
 * ゴミ箱の状態と操作(F-004 基準 7・8・9)。描画はしない。
 * 項目を消す操作(物理削除)と、完全削除の予告を通知する仕組みは持たない(基準 11)。
 */

export type TrashItem = Readonly<components['schemas']['TrashList']['items'][number]>;

export interface TrashState {
  readonly items: readonly TrashItem[];
  /** 保持期間の種類。まだ取得していない間は null */
  readonly retention: 'days' | 'unlimited' | null;
  /** 保持期間の日数。無期限の間と、まだ取得していない間は null */
  readonly retentionDays: number | null;
  readonly loading: boolean;
  readonly error: FilettoError | null;
  /** 誤りが特定の項目の操作(復元)で起きたとき、その項目の id */
  readonly errorItemId: string | null;
}

export interface Trash {
  getState(): TrashState;
  subscribe(listener: (state: TrashState) => void): () => void;
  /** ゴミ箱の一覧を取得する */
  load(): Promise<void>;
  /** 項目を削除前のパスへ戻す。復元先に同じ名前が在れば、誤りのコードは 'conflict' で、項目は残る */
  restore(id: string): Promise<void>;
  /** その項目を復元するボタンへ展開する属性の組 */
  getRestoreProps(item: TrashItem): ActionProps;
}

interface Listing {
  readonly items: readonly TrashItem[];
  readonly retention: 'days' | 'unlimited';
  readonly retentionDays: number | null;
}

function listingOf(body: unknown): Listing | null {
  const candidate = body as { items?: unknown; retention?: unknown; retentionDays?: unknown } | null;
  if (!Array.isArray(candidate?.items)) return null;
  if (candidate.retention !== 'days' && candidate.retention !== 'unlimited') return null;
  return {
    items: candidate.items as TrashItem[],
    retention: candidate.retention,
    retentionDays: typeof candidate.retentionDays === 'number' ? candidate.retentionDays : null,
  };
}

export function createTrash(call: ApiCall): Trash {
  const store = createStore<TrashState>({ items: [], retention: null, retentionDays: null, loading: false, error: null, errorItemId: null });

  const load = async (): Promise<void> => {
    store.update({ loading: true });
    const result = await call('GET', '/api/trash');
    const listing = result.ok ? listingOf(result.body) : null;
    if (listing === null) {
      store.update({ loading: false, error: { code: result.ok ? ERROR_INVALID_RESPONSE : result.code }, errorItemId: null });
      return;
    }
    store.update({ ...listing, loading: false, error: null, errorItemId: null });
  };

  const restore = async (id: string): Promise<void> => {
    store.update({ loading: true });
    const result = await call('POST', `/api/trash/${encodeURIComponent(id)}/restore`);
    if (!result.ok) {
      // 項目は残す(基準 9)。どの項目の操作で起きたかを添える
      store.update({ loading: false, error: { code: result.code }, errorItemId: id });
      return;
    }
    // 成功の応答を受けた後に外す(基準 8)
    store.update({ items: store.getState().items.filter((item) => item.id !== id), loading: false, error: null, errorItemId: null });
  };

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    load,
    restore,
    getRestoreProps(item) {
      const disabled = store.getState().loading;
      return {
        type: 'button',
        disabled,
        'aria-disabled': disabled,
        onClick: () => {
          if (!disabled) void restore(item.id);
        },
      };
    },
  };
}
