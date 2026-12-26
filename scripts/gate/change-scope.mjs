// PR の変更が、製品のコード・依存の定義・検査の道具に触れるかを決める(Filetto の採用者の追加。標準のテンプレートには無い)。
//
// 目的: 文書と記録だけの PR で、製品を対象とする検査(test・static-analysis・ip-clearance・mutation・regulatory・dependency-diff)を
// 起動しない(2026-12-26、AI維持管理者 Takenori Kusaka の決定。本家 process-compass #502)。
// 飛ばしてよいのは、変更の全ファイルが DOC_ONLY に当たる PR だけである。1 件でも外れれば、すべての検査を走らせる。
// PR でない契機(push・schedule・手動)と、差分を取れない場合は、常に走らせる。
//
// 使い方: node scripts/gate/change-scope.mjs   (EVENT・BASE_REF を環境変数で受け、GITHUB_OUTPUT へ product=true|false を書く)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** 文書・記録の置き場。ここだけに触れる PR は、製品を対象とする検査を飛ばす */
export const DOC_ONLY = [/^docs\//, /^context\//, /^specs\//, /^[^/]+\.md$/];

export function decide({ event, changed }) {
  if (event !== 'pull_request') return { product: true, reason: `PR でない契機(${event || '不明'})は、すべての検査を走らせます` };
  if (!Array.isArray(changed) || changed.length === 0) return { product: true, reason: '変更のファイルを読めないため、すべての検査を走らせます' };
  const other = changed.map((f) => f.replace(/\\/g, '/')).filter((f) => !DOC_ONLY.some((re) => re.test(f)));
  if (other.length) return { product: true, reason: `文書・記録の置き場の外に触れています(${other.slice(0, 5).join(', ')}${other.length > 5 ? ` ほか ${other.length - 5} 件` : ''})` };
  return { product: false, reason: `変更の ${changed.length} 件はすべて文書・記録の置き場(docs/・context/・specs/・直下の .md)です。製品を対象とする検査を飛ばします` };
}

function main() {
  const event = process.env.EVENT ?? process.env.GITHUB_EVENT_NAME ?? '';
  const baseRef = process.env.BASE_REF ?? '';
  let result;
  try {
    let changed = [];
    if (event === 'pull_request') {
      const r = spawnSync('git', ['diff', '--name-only', `origin/${baseRef}...HEAD`], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`基底 origin/${baseRef} との差分を取れません`);
      changed = r.stdout.split('\n').filter(Boolean);
    }
    result = decide({ event, changed });
  } catch (e) {
    result = { product: true, reason: `変更の範囲を決められないため、すべての検査を走らせます(${e.message})` };
  }
  console.log(`::notice::製品を対象とする検査: ${result.product ? '実行' : '省略'}。${result.reason}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `product=${result.product}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
