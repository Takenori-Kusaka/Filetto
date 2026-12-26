// change-scope.mjs の判定の試験(Filetto の採用者の追加)。node scripts/gate/test-change-scope.mjs
import { decide } from './change-scope.mjs';
let bad = 0;
const check = (name, ok) => { if (!ok) { bad += 1; console.log(`NG: ${name}`); } else console.log(`ok: ${name}`); };
check('文書だけの PR は飛ばす', decide({ event: 'pull_request', changed: ['docs/a.md', 'context/x/y.md', 'specs/F-001/spec.md', 'README.md'] }).product === false);
check('src に触れれば走らせる', decide({ event: 'pull_request', changed: ['docs/a.md', 'src/a.ts'] }).product === true);
check('tests に触れれば走らせる', decide({ event: 'pull_request', changed: ['tests/a.test.ts'] }).product === true);
check('依存の定義に触れれば走らせる', decide({ event: 'pull_request', changed: ['package.json'] }).product === true);
check('package-lock.json に触れれば走らせる', decide({ event: 'pull_request', changed: ['package-lock.json'] }).product === true);
check('検査の道具に触れれば走らせる', decide({ event: 'pull_request', changed: ['scripts/gate/check-pr.mjs'] }).product === true);
check('ワークフローに触れれば走らせる', decide({ event: 'pull_request', changed: ['.github/workflows/gate-g5.yml'] }).product === true);
check('構成に触れれば走らせる', decide({ event: 'pull_request', changed: ['process.config.json'] }).product === true);
check('下位のディレクトリの .md は文書の置き場の外なら走らせる', decide({ event: 'pull_request', changed: ['src/README.md'] }).product === true);
check('直下の拡張子なしのファイルは走らせる', decide({ event: 'pull_request', changed: ['NOTICE'] }).product === true);
check('変更が空なら走らせる', decide({ event: 'pull_request', changed: [] }).product === true);
check('push は走らせる', decide({ event: 'push', changed: ['docs/a.md'] }).product === true);
check('schedule は走らせる', decide({ event: 'schedule', changed: [] }).product === true);
console.log(bad ? `失敗 ${bad} 件` : '全件が一致');
process.exit(bad ? 1 : 0);
