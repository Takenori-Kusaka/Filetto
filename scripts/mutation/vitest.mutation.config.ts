// 変異試験(Stryker)のときだけ使う Vitest の設定。ふつうのテスト(npm test)は、この設定を使わない。
//
// Stryker は、変異させるソースへ印(変異体の番号など)を埋め込んだ写しを作り、その写しの上でテストを流す。
// 「ソースの文面を読んで、ある文字列が無いことを確かめる」テストは、埋め込まれた印に当たって落ちるので、変異試験の間だけ外す。
// 外すテストは、名前で指定する。足すときは、ソースの文面を読むテストと、時間を測るテストに限る(振る舞いを確かめるテストを外さない)。
import { defineConfig } from 'vitest/config';

const SOURCE_TEXT_TESTS: readonly string[] = [
  // tests/config/retention.test.ts: src/ に保持期間の既定の日数が現れないこと(F-001 基準 10)
  'ソースコードに既定の日数を持たない',
];

/** 時間を測るテスト。埋め込まれた印の分だけ計算が 10 倍ほど遅くなり、変異の有無に関わらず落ちるので、変異試験の間だけ外す */
const TIMING_TESTS: readonly string[] = [
  // tests/index/vector-index.test.ts: 1 万件の検索の時間(F-002 基準 19)
  '1 万件で、検索 1 回が 100 ミリ秒以内',
];

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export default defineConfig({
  test: {
    // ブラウザでの試験は、変異体ごとにページをまとめてブラウザを起動することになり、現実の時間に収まらないので外す
    exclude: ['**/node_modules/**', '**/e2e/**'],
    testNamePattern: new RegExp(`^(?!.*(?:${[...SOURCE_TEXT_TESTS, ...TIMING_TESTS].map(escape).join('|')}))`),
  },
});
