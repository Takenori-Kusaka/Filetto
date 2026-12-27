// 変異試験(G-5 の段 mutation)。この変更が変えた src/ と packages/*/src/ のファイルを Stryker で変異させ、テストが検出した割合を出す。
//
// 使い方: node scripts/mutation/run.mjs [--base <比較の起点。既定は環境変数 PIT_IN_DIFF_BASE、無ければ origin/main>] [--all]
// 出力の最後の 1 行(段の約束): mutation-result: score=<0〜100 の数値 または none> survivors=<生き残りの一覧の所在>
//   none は、対象の変異体が無いとき(src/ の変更が無い、対象から外したファイルだけ)。
// 対象から外すもの: src/version/lore/**(Lore の実物を動かすテストが 1 件あたり数百 ms かかり、変異体ごとの実行が現実の時間に収まらない)。
//   外したファイルは、出力に「対象外」として出す。
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const baseArg = args.indexOf('--base');
const base = baseArg >= 0 ? args[baseArg + 1] : (process.env.PIT_IN_DIFF_BASE ?? 'origin/main');
const all = args.includes('--all');
// 生成したファイル(api-types.ts)は型だけで、変異させる箇所が無い
const EXCLUDED = [/^src\/version\/lore\//, /^packages\/[^/]+\/src\/api-types\.ts$/];
const REPORT = 'reports/mutation/mutation.json';

function changedSources() {
  if (all) {
    return execFileSync('git', ['ls-files', 'src', 'packages'], { encoding: 'utf8' }).split('\n');
  }
  const mergeBase = execFileSync('git', ['merge-base', base, 'HEAD'], { encoding: 'utf8' }).trim();
  return execFileSync('git', ['diff', '--name-only', '--diff-filter=AMR', mergeBase, 'HEAD'], { encoding: 'utf8' }).split('\n');
}

const sources = changedSources()
  .map((file) => file.trim().replace(/\\/g, '/'))
  .filter((file) => /^(src|packages\/[^/]+\/src)\/.+\.ts$/.test(file) && !file.endsWith('.d.ts') && fs.existsSync(file));
const excluded = sources.filter((file) => EXCLUDED.some((pattern) => pattern.test(file)));
const targets = sources.filter((file) => !excluded.includes(file));

for (const file of excluded) console.log(`mutation: 対象外 ${file}`);
if (targets.length === 0) {
  console.log('mutation: 対象の変異体がありません(src/ の変更が無いか、対象から外したファイルだけです)');
  console.log('mutation-result: score=none survivors=対象なし');
  process.exit(0);
}
for (const file of targets) console.log(`mutation: 対象 ${file}`);

fs.rmSync(path.dirname(REPORT), { recursive: true, force: true });
const stryker = path.join('node_modules', '@stryker-mutator', 'core', 'bin', 'stryker.js');
const run = spawnSync(process.execPath, [stryker, 'run', 'stryker.config.json', '--mutate', targets.join(',')], { stdio: 'inherit' });
if (run.status !== 0) {
  console.error(`mutation: Stryker が終了コード ${run.status} で終わりました`);
  process.exit(run.status ?? 1);
}

const report = JSON.parse(fs.readFileSync(REPORT, 'utf8'));
let detected = 0;
let undetected = 0;
const survivors = [];
for (const [file, entry] of Object.entries(report.files ?? {})) {
  for (const mutant of entry.mutants ?? []) {
    if (mutant.status === 'Killed' || mutant.status === 'Timeout') detected += 1;
    else if (mutant.status === 'Survived' || mutant.status === 'NoCoverage') {
      undetected += 1;
      survivors.push(`${file}:${mutant.location?.start?.line ?? '?'} ${mutant.mutatorName} ${mutant.status}`);
    }
  }
}
const total = detected + undetected;
const survivorsFile = 'reports/mutation/survivors.txt';
fs.writeFileSync(survivorsFile, `${survivors.join('\n')}\n`);
if (total === 0) {
  console.log('mutation-result: score=none survivors=対象なし');
  process.exit(0);
}
const score = Math.round((detected / total) * 10000) / 100;
console.log(`mutation: 検出 ${detected} / 生き残り・未被覆 ${undetected}(計 ${total})`);
for (const line of survivors.slice(0, 40)) console.log(`mutation: 生き残り ${line}`);
if (survivors.length > 40) console.log(`mutation: ほか ${survivors.length - 40} 件(${survivorsFile})`);
console.log(`mutation-result: score=${score} survivors=${survivorsFile}`);
