// 第三者の npm パッケージのライセンスの条文を 1 つのファイルへまとめる(F-005 基準 10・11)
//   node scripts/licenses/collect.mjs <node_modules> <出力> [--registered <登録のファイル>] [--only <パッケージ名>]…
// 名前か条文の見つからないパッケージが在れば、その名前を示して終了コード 1 で終える(出力は書かない)。
// パッケージに条文が入っていないものは、registered.json に条文の所在を登録する(名前の末尾の * は、環境ごとの版をまとめて指す)。
// --only は、画面の資産のように一部のパッケージだけを配るときに使う。指した名前が見つからなければ失敗する。末尾の * は、その先が何でも当たる。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOTICE_FILE = /^(licen[cs]e|copying|notice|unlicense|copyright|ofl)|third[-_ ]?party/i;
const CODE_FILE = /\.(c|m)?(js|ts|jsx|tsx|json|map|node|dll|so|dylib)$/i;
const RULE = '='.repeat(80);

/** node_modules の中のパッケージ。入れ子の node_modules も見る。リンク(ワークスペース)は自分の部品なので除く */
function packagesIn(directory) {
  const found = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const target = path.join(directory, entry.name);
    if (entry.name.startsWith('@')) {
      found.push(...packagesIn(target));
      continue;
    }
    if (fs.existsSync(path.join(target, 'package.json'))) found.push(target);
    const nested = path.join(target, 'node_modules');
    if (fs.existsSync(nested)) found.push(...packagesIn(nested));
  }
  return found;
}

/** 条文と帰属のファイル。同梱した辞書やフォントの条文は下のフォルダに在るので、中まで見る */
function noticesIn(directory, inside = '') {
  const found = [];
  for (const entry of fs.readdirSync(path.join(directory, inside), { withFileTypes: true })) {
    const relative = path.posix.join(inside, entry.name);
    if (entry.isDirectory()) {
      if (/^licen[cs]es$/i.test(entry.name)) found.push(...filesUnder(directory, relative));
      else if (entry.name !== 'node_modules') found.push(...noticesIn(directory, relative));
    } else if (entry.isFile() && NOTICE_FILE.test(entry.name) && !CODE_FILE.test(entry.name)) found.push(relative);
  }
  return found.sort();
}

const filesUnder = (directory, inside) =>
  fs.readdirSync(path.join(directory, inside), { withFileTypes: true }).flatMap((entry) => {
    const relative = path.posix.join(inside, entry.name);
    return entry.isDirectory() ? filesUnder(directory, relative) : [relative];
  });

/** package.json の license。古い書き方(オブジェクト、licenses の配列)も読む */
function licenseNameOf(manifest) {
  const nameOf = (value) => (typeof value === 'string' ? value : value?.type);
  const names = [manifest.license ?? manifest.licenses].flat().map(nameOf).filter((name) => typeof name === 'string' && name.trim() !== '');
  return names.length === 0 || names.some((name) => /^(unlicensed|see license)/i.test(name)) ? undefined : names.join(' OR ');
}

const matches = (pattern, name) => (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern);

/** 解釈できなければ undefined */
function readArguments() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { registered: { type: 'string', default: path.join(HERE, 'registered.json') }, only: { type: 'string', multiple: true, default: [] } },
    });
    return positionals.length === 2 ? { modules: positionals[0], output: positionals[1], registeredPath: values.registered, only: values.only } : undefined;
  } catch {
    return undefined;
  }
}

const args = readArguments();
if (args === undefined) {
  console.error('使い方: node scripts/licenses/collect.mjs <node_modules> <出力> [--registered <登録のファイル>] [--only <パッケージ名>]…');
  process.exit(64);
}
const { modules, output, registeredPath, only } = args;
const registered = JSON.parse(fs.readFileSync(registeredPath, 'utf8'));
const registeredFor = (name) => registered[name] ?? Object.entries(registered).find(([key]) => key.endsWith('*') && name.startsWith(key.slice(0, -1)))?.[1];
const problems = [];
const seen = new Set();
const sections = [];
for (const directory of packagesIn(modules)) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  if (only.length > 0 && !only.some((name) => matches(name, manifest.name))) continue;
  seen.add(manifest.name);
  const label = `${manifest.name} ${manifest.version}`;
  const entry = registeredFor(manifest.name);
  const license = licenseNameOf(manifest) ?? entry?.license;
  const texts = [
    ...noticesIn(directory).map((file) => ({ file, body: fs.readFileSync(path.join(directory, file), 'utf8') })),
    ...(entry?.texts ?? []).map((file) => ({ file, body: fs.readFileSync(path.resolve(path.dirname(registeredPath), file), 'utf8') })),
  ].filter(({ body }) => body.trim() !== '');
  // 帰属の表示だけでは条文にならない
  const hasText = texts.some(({ file }) => !/^(notice|copyright)/i.test(path.posix.basename(file)));
  if (license === undefined) problems.push(`${label}: ライセンスの名前が見つかりません`);
  if (!hasText) problems.push(`${label}: ライセンスの条文が見つかりません`);
  sections.push({ label, text: [RULE, label, `License: ${license}`, ...texts.flatMap(({ file, body }) => [`--- ${file}`, body.trimEnd()]), ''].join('\n') });
}
for (const name of only) if (![...seen].some((found) => matches(name, found))) problems.push(`${name}: パッケージが見つかりません`);
if (sections.length === 0) problems.push(`${modules}: パッケージが 1 つも見つかりません`);
if (problems.length > 0) {
  console.error(`第三者のライセンスをまとめられません。条文を確かめ、scripts/licenses/registered.json へ登録してください\n${problems.map((line) => `- ${line}`).join('\n')}`);
  process.exit(1);
}
sections.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
fs.writeFileSync(output, `Filetto に含まれる第三者のソフトウェアのライセンス\n\n${sections.map(({ text }) => text).join('\n')}`);
console.log(`${sections.length} 件のパッケージの条文を ${output} へまとめました`);
