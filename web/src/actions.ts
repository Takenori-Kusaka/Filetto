// 操作の手順。同じ名前の扱い(置き換える・スキップ・両方とも残す)を決めてから、コアへ渡す
import type { FileEntry, FileOperationItem } from '@filetto/core';
import { listFolder, operations } from './client';
import { errorText } from './messages';
import { copyName, freeName, join, nameOf, parentOf } from './names';

export type Answer = 'replace' | 'skip' | 'both' | 'cancel';
export interface Outcome {
  /** 結果の知らせ。空なら出さない */
  readonly message: string;
  /** 失敗した項目と理由。空なら失敗は無い */
  readonly problem: string;
  /** 行き先のパス(選び直すため) */
  readonly arrived: readonly string[];
}
const NOTHING: Outcome = { message: '', problem: '', arrived: [] };

interface Plan {
  readonly kind: FileEntry['kind'];
  readonly to: string;
  readonly from?: string;
  readonly content?: Blob;
}
/** 1 個なら名前、2 個以上なら数 */
const whatOf = (paths: readonly string[]): string => (paths.length === 1 ? nameOf(paths[0] ?? '') : `${paths.length} 個の項目`);
export type Transfer = 'copy' | 'move' | 'upload';
export type Source = Pick<FileEntry, 'path' | 'kind'>;

const problemsOf = (items: readonly FileOperationItem[]): string =>
  items.filter((item) => item.status === 'failed').map((item) => `${nameOf(item.path)}: ${errorText(item.error?.code)}`).join('、');
const arrivedOf = (items: readonly FileOperationItem[]): string[] => items.filter((item) => item.status === 'done').map((item) => item.to ?? item.path);

/** 置き換えるときの、ごみ箱へ入れる操作と置く操作を、「元に戻す」の 1 回分にする */
const transfer = (...input: Parameters<typeof transferEach>): Promise<Outcome> => operations.group(() => transferEach(...input));

async function transferEach(how: Transfer, plans: readonly Plan[], ask: (names: readonly string[]) => Promise<Answer>): Promise<Outcome> {
  const taken = new Map<string, Map<string, FileEntry['kind']>>();
  for (const folder of new Set(plans.map((plan) => parentOf(plan.to)))) taken.set(folder, new Map((await listFolder(folder)).map((entry) => [entry.name, entry.kind])));
  const namesAt = (path: string): Map<string, FileEntry['kind']> => taken.get(parentOf(path)) ?? new Map();

  // 同じ場所へのコピーは、聞かずに別の名前にする
  let ready = plans.map((plan) => {
    if (how !== 'copy' || plan.from !== plan.to) return plan;
    const names = namesAt(plan.to);
    const name = copyName(nameOf(plan.to), plan.kind, (candidate) => names.has(candidate));
    names.set(name, plan.kind);
    return { ...plan, to: join(parentOf(plan.to), name) };
  });
  const isSame = (plan: Plan): boolean => plans.includes(plan) && namesAt(plan.to).has(nameOf(plan.to));
  const same = ready.filter(isSame);
  let problem = '';
  if (same.length > 0) {
    const answer = await ask(same.map((plan) => nameOf(plan.to)));
    if (answer === 'cancel') return NOTHING;
    if (answer === 'skip') ready = ready.filter((plan) => !isSame(plan));
    if (answer === 'both') {
      ready = ready.map((plan) => {
        if (!isSame(plan)) return plan;
        const names = namesAt(plan.to);
        const name = freeName(nameOf(plan.to), plan.kind, (candidate) => names.has(candidate));
        names.set(name, plan.kind);
        return { ...plan, to: join(parentOf(plan.to), name) };
      });
    }
    if (answer === 'replace') {
      await operations.remove(same.map((plan) => ({ path: plan.to, kind: namesAt(plan.to).get(nameOf(plan.to)) ?? plan.kind })));
      const { items } = operations.getState();
      problem = problemsOf(items);
      // 片付けられなかった所へは置かない
      const stuck = new Set(items.filter((item) => item.status === 'failed').map((item) => item.path));
      ready = ready.filter((plan) => !stuck.has(plan.to));
    }
  }
  if (ready.length === 0) return { ...NOTHING, problem };
  if (how === 'upload') await operations.upload(ready.flatMap((plan) => (plan.content === undefined ? [] : [{ path: plan.to, content: plan.content }])));
  else {
    const items = ready.map((plan) => ({ from: plan.from ?? '', to: plan.to, kind: plan.kind }));
    await (how === 'copy' ? operations.copy(items) : operations.move(items));
  }
  const { items } = operations.getState();
  const arrived = arrivedOf(items);
  const verb = { copy: 'コピーしました', move: '移動しました', upload: 'アップロードしました' }[how];
  return { message: arrived.length === 0 ? '' : `${whatOf(arrived)} を${verb}`, problem: [problem, problemsOf(items)].filter((text) => text !== '').join('、'), arrived };
}

export async function place(how: 'copy' | 'move', sources: readonly Source[], folder: string, ask: (names: readonly string[]) => Promise<Answer>): Promise<Outcome> {
  const plans = sources.map(({ path, kind }) => ({ kind, from: path, to: join(folder, nameOf(path)) }));
  // 自分の中へ入るものだけを外し、残りは行う
  const isInside = (plan: (typeof plans)[number]): boolean => plan.kind === 'directory' && (folder === plan.from || folder.startsWith(`${plan.from}/`));
  const problem = plans.filter(isInside).map((plan) => `${nameOf(plan.from)}: ${errorText('into-itself')}`).join('、');
  const ready = plans.filter((plan) => !isInside(plan) && (how === 'copy' || plan.from !== plan.to));
  const outcome = ready.length === 0 ? NOTHING : await transfer(how, ready, ask);
  return { ...outcome, problem: [problem, outcome.problem].filter((text) => text !== '').join('、') };
}

/** PC から選ばれたもの。path は、選んだフォルダーからの相対パス */
export interface Picked {
  readonly files: readonly { readonly path: string; readonly content: Blob }[];
  /** 中身の無いフォルダー */
  readonly emptyFolders: readonly string[];
}

export async function upload(picked: Picked, folder: string, ask: (names: readonly string[]) => Promise<Answer>): Promise<Outcome> {
  let problem = '';
  for (const path of picked.emptyFolders) {
    await operations.createFolder(join(folder, path));
    const [item] = operations.getState().items;
    // 既に在れば、作る必要が無い
    if (item?.status === 'failed' && item.error?.code !== 'conflict') problem = problemsOf([item]);
  }
  if (picked.files.length === 0) return { ...NOTHING, problem, message: picked.emptyFolders.length > 0 && problem === '' ? 'アップロードしました' : '' };
  const outcome = await transfer('upload', picked.files.map(({ path, content }) => ({ kind: 'file', to: join(folder, path), content })), ask);
  return { ...outcome, problem: [problem, outcome.problem].filter((text) => text !== '').join('、') };
}

export async function createFolder(folder: string): Promise<Outcome> {
  const names = new Set((await listFolder(folder)).map((entry) => entry.name));
  const first = '新しいフォルダー';
  await operations.createFolder(join(folder, names.has(first) ? freeName(first, 'directory', (name) => names.has(name)) : first));
  const { items } = operations.getState();
  return { message: arrivedOf(items).length === 0 ? '' : 'フォルダーを作成しました', problem: problemsOf(items), arrived: arrivedOf(items) };
}

/** 名前ではなく、場所の指定として読まれるもの。サーバーは別の誤り(範囲の外)を返すので、先に見分ける */
const NOT_A_NAME = /^[A-Za-z]:|[\\/]/;

export async function rename(entry: Source, name: string): Promise<Outcome> {
  if (NOT_A_NAME.test(name)) return { ...NOTHING, problem: errorText('invalid-name') };
  await operations.move([{ from: entry.path, to: join(parentOf(entry.path), name), kind: entry.kind }]);
  const { items } = operations.getState();
  return { message: arrivedOf(items).length === 0 ? '' : '名前を変更しました', problem: problemsOf(items), arrived: arrivedOf(items) };
}

export async function remove(sources: readonly Source[]): Promise<Outcome> {
  await operations.remove(sources.map(({ path, kind }) => ({ path, kind })));
  const { items } = operations.getState();
  const gone = items.filter((item) => item.status === 'done').map((item) => item.path);
  return { message: gone.length === 0 ? '' : `${whatOf(gone)} をごみ箱へ移動しました`, problem: problemsOf(items), arrived: [] };
}

export async function undo(): Promise<Outcome> {
  await operations.undo();
  const { items } = operations.getState();
  const problem = problemsOf(items);
  return { message: problem === '' ? '元に戻しました' : '', problem, arrived: [] };
}

/** ドラッグされたものを、フォルダーの構成ごと読む。イベントの中で呼ぶ(後からは読めない) */
export async function readDropped(data: DataTransfer): Promise<Picked> {
  const files: { path: string; content: Blob }[] = [];
  const emptyFolders: string[] = [];
  const walk = async (entry: FileSystemEntry, path: string): Promise<void> => {
    if (entry.isFile) {
      files.push({ path, content: await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)) });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    let count = 0;
    // 1 回に返るのは一部だけ(Chromium は 100 件)なので、空になるまで読む
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (batch.length === 0) break;
      count += batch.length;
      for (const child of batch) await walk(child, `${path}/${child.name}`);
    }
    if (count === 0) emptyFolders.push(path);
  };
  // 待つと data が空になるので、先に全部を取り出す。フォルダーだけを中までたどる
  const dropped = [...data.items].filter((item) => item.kind === 'file').map((item) => ({ entry: item.webkitGetAsEntry(), file: item.getAsFile() }));
  for (const { entry, file } of dropped) {
    if (entry?.isDirectory) await walk(entry, entry.name);
    else if (file !== null) files.push({ path: file.name, content: file });
  }
  return { files, emptyFolders };
}

export const pickedFrom = (files: FileList): Picked => ({ files: [...files].map((file) => ({ path: file.webkitRelativePath || file.name, content: file })), emptyFolders: [] });
