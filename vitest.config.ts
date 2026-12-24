import { defineConfig } from 'vitest/config';

// カバレッジの集計は、G-5 の coverage-check が coverage/coverage-summary.json(istanbul 形式)と
// coverage/coverage-final.json を読む(adapters/node.json)。下限は構成(process.config.json の ci.coverageThreshold)が持ち、
// ここには置かない。
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'istanbul',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'json-summary', 'json'],
      reportsDirectory: 'coverage',
    },
  },
});
