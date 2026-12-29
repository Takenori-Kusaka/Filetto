// ネットワークを切った状態で、取り込みと検索のテスト(tests/offline)を流す(F-002 基準 11)。
//   1. モデルが手元に無ければ取得する(置き場は .models。ここだけネットワークを使う)
//   2. Linux では、ネットワークの無い名前空間(unshare --net)の中でテストを流す
// ほかの OS では切る手段が無いので、代わりに流さず、終了コード 2 で知らせる(--allow-network を付けると、切らずに流す)
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const modelPath = path.join(root, '.models');
const run = (command, args, env = {}) => {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
const vitest = [path.join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--dir', 'tests/offline', '--testTimeout', '60000'];

run(process.execPath, [path.join(root, 'scripts/offline/fetch-models.mjs'), modelPath]);
if (process.argv.includes('--allow-network')) run(process.execPath, vitest, { FILETTO_TEST_MODEL_PATH: modelPath });
else if (process.platform !== 'linux') {
  console.error('offline: この OS ではネットワークを切って流せません。切らずに流すなら --allow-network を付けてください');
  process.exit(2);
} else {
  const inside = [process.execPath, ...vitest];
  // 利用者の名前空間を作れる環境では、管理者の権限が要らない。作れなければ sudo で作り、中では元の利用者に戻す
  const plain = ['--map-current-user', '--net'];
  if (spawnSync('unshare', [...plain, 'true']).status === 0) run('unshare', [...plain, ...inside], { FILETTO_TEST_MODEL_PATH: modelPath });
  else run('sudo', ['unshare', '--net', 'sudo', '-u', `#${process.getuid()}`, 'env', `PATH=${process.env.PATH}`, `HOME=${process.env.HOME}`, `FILETTO_TEST_MODEL_PATH=${modelPath}`, ...inside]);
}
