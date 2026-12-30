import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/** 子孫も含めて終わらせる(LibreOffice の起動コマンドは、本体を別のプロセスとして起こす) */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // 既に終わっている
  }
}

/** 1 つの命令を動かし、終わりを待つ。timeoutMs を超えたら終わらせて 'timeout' */
export function run(command: string, args: readonly string[], timeoutMs: number): Promise<'ok' | 'failed' | 'timeout'> {
  return new Promise((resolve) => {
    // POSIX では、まとめて終わらせられるように、別のプロセスグループで起こす
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    const settle = (ok: boolean): void => {
      clearTimeout(timer);
      resolve(timedOut ? 'timeout' : ok ? 'ok' : 'failed');
    };
    child.once('error', () => settle(false));
    child.once('exit', (code) => settle(code === 0));
  });
}
