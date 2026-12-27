import { LoreVersionStore } from './lore/lore-version-store.js';
import type { VersionStore } from './version-store.js';

export { VersionStoreError } from './version-store.js';
export type { CorruptedVersion, VerificationReport, VersionRecord, VersionStore, VersionStoreErrorCode } from './version-store.js';
export { startPeriodicVerification } from './periodic-verification.js';
export { openVersionReadLog } from './read-log.js';
export type { VersionReadFailure, VersionReadLog } from './read-log.js';

/** 保管領域を開く(無ければ作る)。clock は savedAt に使う時刻の注入(省けば現在時刻) */
export function openVersionStore(options: { storagePath: string; clock?: () => Date }): Promise<VersionStore> {
  return LoreVersionStore.open(options.storagePath, options.clock ?? (() => new Date()));
}
