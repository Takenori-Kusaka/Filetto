import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

/** 中のファイルが開いている間に、OS が返す誤り。Windows と、Windows のフォルダーをつないだコンテナで起きる */
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WAITS_MS = [20, 50, 100, 200, 400, 800, 1_500];

/**
 * フォルダーの実体を動かす。索引のための読み取りなどで中のファイルが開いていると断られるので、合わせて約 3 秒まで待ってやり直す。
 * 待つ間に動かす先へ何かが置かれたら、やり直さない(空のフォルダーなどを上書きしないため)。
 */
export async function renameFolder(from: string, to: string, isFree: () => boolean): Promise<void> {
  for (const wait of [...WAITS_MS, null]) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (wait === null || !BUSY.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await sleep(wait);
      if (!isFree()) throw error;
    }
  }
}
