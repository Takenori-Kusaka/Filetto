import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * 入れてある部品の版。派生物へ「何で作ったか」を記録するために使う。
 * package.json を公開していない部品が在るので、入口のファイルから上のディレクトリへたどる
 */
export function packageVersion(name: string): string {
  let directory = path.dirname(createRequire(import.meta.url).resolve(name));
  for (;;) {
    const manifest = path.join(directory, 'package.json');
    if (fs.existsSync(manifest)) {
      const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name?: string; version?: string };
      if (parsed.name === name && parsed.version !== undefined) return parsed.version;
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error(`部品 ${name} の版が分かりません`);
    directory = parent;
  }
}
