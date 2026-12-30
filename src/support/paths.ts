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

/** Windows で作れないか、別のもの(副ストリーム・装置)を指す名前。置いた文書を別の OS へ移せるように、どの OS でも拒む */
// eslint-disable-next-line no-control-regex
const INVALID_NAME = /[<>:"|?*\u0000-\u001f]|[. ]$|^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

/** 相対パス(区切りは '/')の途中か末尾に、使えない名前が在るか */
export const hasInvalidName = (relative: string): boolean => relative.split('/').some((name) => INVALID_NAME.test(name));

/** target の、無い親を作る。返り値を呼ぶと、ここで作った分だけを消す(中に何か在れば残す) */
export function makeParents(target: string): () => void {
  const made: string[] = [];
  for (let folder = path.dirname(target); !fs.existsSync(folder); folder = path.dirname(folder)) made.push(folder);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return () => {
    try {
      for (const folder of made) fs.rmdirSync(folder);
    } catch {
      // 空でない。ほかの操作が置いたものなので残す
    }
  };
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
