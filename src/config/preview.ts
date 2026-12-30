/** Office 文書の変換に使う LibreOffice の場所の設定(F-006 基準 19)。運用に依る値は環境変数から読む(context/standards/extensibility.md) */
import * as fs from 'node:fs';
import path from 'node:path';
import { ConfigError } from './index.js';

/** LibreOffice の命令(soffice)のファイル */
export const ENV_SOFFICE_PATH = 'FILETTO_SOFFICE_PATH';

const isFile = (file: string): boolean => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true;

/** 決まった導入の場所と PATH。Windows の soffice.exe は変換の終わりを待たないので、待つほうの soffice.com を使う */
function usualPlaces(env: Readonly<Record<string, string | undefined>>): string[] {
  const windows = process.platform === 'win32';
  const name = windows ? 'soffice.com' : 'soffice';
  const installed = windows
    ? [env['ProgramFiles'], env['ProgramFiles(x86)']].flatMap((base) => (base ? [path.join(base, 'LibreOffice', 'program', name)] : []))
    : ['/usr/bin/soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice'];
  const onPath = (env['PATH'] ?? env['Path'] ?? '').split(path.delimiter).filter((folder) => path.isAbsolute(folder));
  return [...installed, ...onPath.map((folder) => path.join(folder, name))];
}

/** 見つからなければ officeCommand を持たない(文書は文字で見せる)。環境変数の指すファイルが無いときは ConfigError */
export function loadPreviewConfig(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly candidates?: readonly string[] } = {},
): { readonly officeCommand?: string } {
  const configured = env[ENV_SOFFICE_PATH];
  if (configured) {
    if (!isFile(configured)) throw new ConfigError([ENV_SOFFICE_PATH]);
    return { officeCommand: configured };
  }
  const found = (options.candidates ?? usualPlaces(env)).find(isFile);
  return found === undefined ? {} : { officeCommand: found };
}
