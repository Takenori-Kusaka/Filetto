import path from 'node:path';

/**
 * inner が outer と同じか、その中に在るか。
 * 「..」で始まる名前(「..notes」など)は、ふつうの名前として扱う(上のディレクトリを指すのは「..」そのものだけ)
 */
export function isWithin(inner: string, outer: string): boolean {
  const relative = path.relative(outer, inner);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
