import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const LORE_PACKAGE = '@lore-vcs/sdk';
const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const ALLOWED_PREFIX = 'version/lore/';

/** All .ts files under dir, as POSIX-style paths relative to src/. */
function listTypeScriptFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...listTypeScriptFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      found.push(path.relative(srcRoot, full).split(path.sep).join('/'));
    }
  }
  return found;
}

function filesMentioningLore(): string[] {
  expect(fs.existsSync(srcRoot), `src/ が無い: ${srcRoot}`).toBe(true);
  return listTypeScriptFiles(srcRoot)
    .filter((relative) => fs.readFileSync(path.join(srcRoot, relative), 'utf8').includes(LORE_PACKAGE))
    .sort();
}

describe('Lore の境界', () => {
  it('F-001/AC-17 @lore-vcs/sdk を含むファイルは src/version/lore/ の下にしか無い', () => {
    const outside = filesMentioningLore().filter((relative) => !relative.startsWith(ALLOWED_PREFIX));
    expect(outside).toEqual([]);
  });

  it('F-001/AC-17 src/version/lore/ の下に @lore-vcs/sdk を含むファイルが 1 件以上ある', () => {
    const inside = filesMentioningLore().filter((relative) => relative.startsWith(ALLOWED_PREFIX));
    expect(inside.length).toBeGreaterThanOrEqual(1);
  });
});
