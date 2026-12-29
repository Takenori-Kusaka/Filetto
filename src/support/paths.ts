import fs from 'node:fs';
import path from 'node:path';

/**
 * inner が outer と同じか、その中に在るか。
 * 「..」で始まる名前(「..notes」など)は、ふつうの名前として扱う(上のディレクトリを指すのは「..」そのものだけ)
 */
export function isWithin(inner: string, outer: string): boolean {
  const relative = path.relative(outer, inner);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** リンクをたどった実際の場所。まだ無いパスは、在る所までをたどる */
export function realLocation(target: string): string {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    const parent = path.dirname(absolute);
    return parent === absolute ? absolute : path.join(realLocation(parent), path.basename(absolute));
  }
}
