/**
 * プロセスの入口。`npm start`(HTTP の待ち受け)か、`node dist/main.js --mcp-stdio`(MCP を標準入出力で話す)。
 * 組み立ては src/server の start に在り、ここは環境と終了の合図をつなぐだけ。
 */
import { start } from './server/index.js';

const result = await start({ env: process.env, argv: process.argv.slice(2), stderr: process.stderr });
if (!result.ok) {
  process.exitCode = result.exitCode;
} else {
  const { running } = result;
  const stop = (): void => {
    void running.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
