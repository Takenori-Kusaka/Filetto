/** 埋め込みのモデルのファイルを、決まった版・決まった内容でそろえる(F-002 基準28・37) */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ModelManifest {
  readonly name: string;
  /** 版(コミット)まで含む取得元 */
  readonly baseUrl: string;
  readonly dimensions: number;
  /** 1 つの文に使うトークンの上限(超えた分は切り捨てる) */
  readonly maximumTokens: number;
  readonly queryPrefix: string;
  readonly passagePrefix: string;
  readonly files: readonly { readonly path: string; readonly size: number; readonly sha256: string }[];
}

type ModelFile = ModelManifest['files'][number];

export type ModelFiles =
  | { readonly status: 'ready'; readonly directory: string; readonly downloaded: readonly string[] }
  | { readonly status: 'unavailable'; readonly message: string };

const BUNDLED_MANIFEST = fileURLToPath(new URL('../../config/models.json', import.meta.url));

export function loadModelManifest(manifestPath: string = BUNDLED_MANIFEST): ModelManifest {
  return (JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { embedding: ModelManifest }).embedding;
}

async function matches(target: string, file: ModelFile): Promise<boolean> {
  try {
    if ((await fs.promises.stat(target)).size !== file.size) return false;
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(target)) hash.update(chunk as Uint8Array);
    return hash.digest('hex') === file.sha256;
  } catch {
    return false;
  }
}

/** 途中のファイルへ書き、内容を確かめてから正しい名前にする(壊れたものを正しい名前で残さない) */
async function download(url: string, target: string, file: ModelFile, fetchFile: (url: string) => Promise<Response>): Promise<void> {
  const partial = `${target}.${process.pid}.part`;
  try {
    const response = await fetchFile(url);
    if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(partial, response.body as unknown as AsyncIterable<Uint8Array>);
    if (!(await matches(partial, file))) throw new Error('取得した内容が、定めたハッシュと一致しません');
    await fs.promises.rename(partial, target);
  } finally {
    await fs.promises.rm(partial, { force: true });
  }
}

/** 例外を投げず、そろえられなかったことを結果で返す */
export async function ensureModelFiles(options: {
  readonly modelPath: string;
  readonly manifest: ModelManifest;
  readonly fetch?: (url: string) => Promise<Response>;
}): Promise<ModelFiles> {
  const { manifest } = options;
  const fetchFile = options.fetch ?? ((url: string) => fetch(url));
  const directory = path.join(options.modelPath, manifest.name);
  const downloaded: string[] = [];
  for (const file of manifest.files) {
    const target = path.join(directory, ...file.path.split('/'));
    if (await matches(target, file)) continue;
    try {
      await download(`${manifest.baseUrl}${file.path}`, target, file, fetchFile);
    } catch (error) {
      return { status: 'unavailable', message: `モデル ${manifest.name} の ${file.path} を用意できません: ${error instanceof Error ? error.message : String(error)}` };
    }
    downloaded.push(file.path);
  }
  return { status: 'ready', directory, downloaded };
}
