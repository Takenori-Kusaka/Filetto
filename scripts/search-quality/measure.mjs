// 「見つからない」の判定を、実際のモデルと文書で測る(F-007 基準 14)。
//   node scripts/search-quality/measure.mjs http://127.0.0.1:8796
// questions.json は、2026-12-30 の受入テストの見本 46 件に対して作った質問。answered は答えの在る話題、unanswered は無い話題。
// 見本の文書はリポジトリに入れていないので、CI では動かさない。ほかの文書で測るときは、質問も作り直す。
import fs from 'node:fs';

const MINIMUM_ANSWERED = 30;
const MINIMUM_UNANSWERED = 18;

const base = process.argv[2];
if (base === undefined) throw new Error('サーバーの URL を渡してください');
const { answered, unanswered } = JSON.parse(fs.readFileSync(new URL('questions.json', import.meta.url), 'utf8'));

const ask = async (question) => {
  const response = await fetch(`${base}/api/search?${new URLSearchParams({ q: question, include: 'match' })}`);
  if (response.status !== 200) throw new Error(`検索が ${response.status} を返しました: ${question}`);
  const { mode, preparing, pending, hits, weak } = await response.json();
  // 読み終えていない、またはモデルの無い状態で測ると、判定の結果にならない
  if (mode !== 'hybrid' || preparing || pending > 0) throw new Error(`測れる状態ではありません: mode ${mode}、preparing ${preparing}、pending ${pending}`);
  return { question, found: hits.length > 0, weak };
};

const report = async (label, questions) => {
  const results = [];
  for (const question of questions) results.push(await ask(question));
  const count = (test) => results.filter(test).length;
  console.log(`${label} ${results.length} 件: 結果あり ${count((r) => r.found && !r.weak)}、近い内容と断る ${count((r) => r.found && r.weak)}、0 件 ${count((r) => !r.found)}`);
  return results;
};

const withAnswer = (await report('答えの在る質問', answered)).filter((result) => result.found).length;
const withoutAnswer = (await report('答えの無い質問', unanswered)).filter((result) => !result.found).length;
const passed = withAnswer >= MINIMUM_ANSWERED && withoutAnswer >= MINIMUM_UNANSWERED;
console.log(passed ? '基準 14 を満たす' : '基準 14 を満たさない');
process.exitCode = passed ? 0 : 1;
