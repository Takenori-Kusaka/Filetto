// 同梱の Dockerfile と compose.yaml の通しの試験(F-005 基準 1〜9 と、10 として F-006 基準 19・21・22)。
//   node scripts/container/verify.mjs
// 試験専用の compose のプロジェクト・空いているポート・一時フォルダを使い、終わったら消す(イメージ filetto は残す)。
// 初めての起動でモデル約 200 MB を取得するので、ネットワークが要る。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORPUS = path.join(ROOT, 'docs', 'spikes', 'assets', 'corpus');
const PROJECT = 'filetto-verify';
const VOLUME = `${PROJECT}_state`;
const SECOND = 1000;
const MINUTE = 60 * SECOND;

// The words are only in the picture: the name of the file does not have them
const IMAGE = { name: 'picture-01.png', from: 'fig-kakei-01.png', query: '家計調査の世帯区分', word: '世帯区分' };
const NOTE = { name: 'note-01.txt', content: 'コンテナの試験で、削除して戻す文書。\n' };
const OFFICE = { name: 'office-01.docx', from: 'kochi-01.docx' };
// Given while the container is stopped, so that the next start has work to do when it is stopped again
const WORK = ['scan-kochi-04.pdf', 'scan-kaminokawa-03.pdf', 'fig-digital-01.png', 'fig-digital-02.png'];

const TITLES = {
  1: '環境変数なしの定義で 8787 番に開き、起動して画面を返す',
  2: 'ポートを 127.0.0.1 だけに公開する',
  3: '文書のフォルダとポートを環境変数で変えられる',
  4: '初めての起動でモデルを取得し、画像の中の文字を検索に出す',
  5: 'コンテナを作り直しても、台帳・バージョン・派生物・モデルをそのまま使う',
  6: 'root でない利用者で動く',
  7: '削除と復元を、複製せずに行う',
  8: 'SIGTERM から 10 秒以内に終了する',
  9: '/api/health を使う死活の検査を定義し、healthy になる',
  10: 'Word の文書を PDF と縮小表示にして返し、2 回目は作り直さない',
};

const startedAt = Date.now();
const log = (text) => console.log(`[${((Date.now() - startedAt) / SECOND).toFixed(0).padStart(4)}s] ${text}`);

// ---------------------------------------------------------------- docker

/** The environment without the settings of the person who runs this */
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(FILETTO|COMPOSE)_/i.test(name)));
cleanEnv.COMPOSE_DISABLE_ENV_FILE = '1';

function run(args, { env = cleanEnv, timeout = 2 * MINUTE, show = false, allowFailure = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { cwd: ROOT, env, timeout, windowsHide: true, stdio: ['ignore', show ? 'inherit' : 'pipe', show ? 'inherit' : 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (text) => (stdout += text));
    child.stderr?.setEncoding('utf8').on('data', (text) => (stderr += text));
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0 || allowFailure) resolve({ code, stdout, stderr });
      else reject(new Error(`docker ${args.slice(0, 6).join(' ')} が失敗しました(${signal ?? code}): ${stderr.trim().slice(-800)}`));
    });
  });
}

const COMPOSE = ['compose', '-p', PROJECT, '-f', path.join(ROOT, 'compose.yaml')];
const compose = (args, options) => run([...COMPOSE, ...args], options);
const composeConfig = async (env) => JSON.parse((await compose(['config', '--format', 'json'], { env })).stdout);

async function inspect(container) {
  return JSON.parse((await run(['container', 'inspect', container])).stdout)[0];
}

/** Runs a script of Node.js in the container, and returns the JSON that it writes */
async function inside(container, script, ...args) {
  return JSON.parse((await run(['exec', container, 'node', '-e', script, ...args])).stdout);
}

/** Every file below the directories given: path, inode, size, times, and SHA-256 (only of small files) */
const SNAPSHOT = `
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const files = [];
for (const root of process.argv.slice(1)) {
  if (!fs.existsSync(root)) continue;
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const stat = fs.statSync(file, { bigint: true });
    const sha256 = stat.size < 5000000n ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
    files.push({ path: file, inode: stat.dev + ':' + stat.ino, size: Number(stat.size), mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs), sha256 });
  }
}
console.log(JSON.stringify(files.sort((a, b) => (a.path < b.path ? -1 : 1))));
`;
const snapshot = (container, ...directories) => inside(container, SNAPSHOT, ...directories);

// ---------------------------------------------------------------- waiting

/**
 * Asks `probe` until it returns something other than undefined. Stops early when the container is not running any more.
 */
async function waitFor(what, container, limit, probe) {
  const from = Date.now();
  let reported = from;
  let last = '';
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error.cause?.code ?? error.message;
    }
    const { State: state, RestartCount: restarts } = await inspect(container);
    if (!state.Running || state.Restarting || restarts > 0) throw new Error(`${what}を待つ間に、コンテナが終了しました(終了コード ${state.ExitCode}、再起動 ${restarts} 回)`);
    if (Date.now() - from > limit) throw new Error(`${what}が、${limit / SECOND} 秒以内に起きませんでした${last === '' ? '' : `(最後の誤り: ${last})`}`);
    if (Date.now() - reported > 30 * SECOND) {
      reported = Date.now();
      log(`${what}を待っています`);
    }
    await sleep(SECOND);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------- the criteria

/** criterion -> the reasons of its failures. A criterion that is not in it was not reached */
const results = new Map();

/** Several steps may belong to one criterion: it passes only when all of them do */
async function criterion(number, step) {
  const failures = results.get(number) ?? [];
  results.set(number, failures);
  try {
    await step();
  } catch (error) {
    failures.push(error.message.split('\n').slice(0, 12).join(' / '));
    log(`基準 ${number}: ${error.message}`);
  }
}

const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
/** Everything on this computer that the test makes is below it */
let workDir;
let dataDir;
let env;

const get = (target, init = {}) => fetch(`${origin}${target}`, { signal: AbortSignal.timeout(30 * SECOND), ...init });

async function json(target, init) {
  const response = await get(target, init);
  const text = await response.text();
  assert.equal(response.status, 200, `${init?.method ?? 'GET'} ${target} は 200 のはずが ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const isHealthy = async () => ((await get('/api/health')).ok ? true : undefined);

/** Starts the container (makes it if it is not there), waits until it answers, and returns its id */
async function up({ options = [], settings = env } = {}) {
  await compose(['up', '-d', ...options], { env: settings, timeout: 25 * MINUTE, show: true });
  const id = (await compose(['ps', '-a', '-q', 'filetto'], { env: settings })).stdout.trim();
  assert.match(id, /^[0-9a-f]+$/, 'compose のコンテナが見つかりません');
  await waitFor('/api/health の応答', id, 2 * MINUTE, isHealthy);
  return id;
}

/** The candidates of the picture whose text has the word that is written in it */
async function searchImage() {
  const result = await json(`/api/search?q=${encodeURIComponent(IMAGE.query)}`);
  const hits = result.hits.filter((hit) => hit.files.some((file) => file.path === IMAGE.name) && hit.text.replace(/\s/g, '').includes(IMAGE.word));
  return { result, hits };
}

/** docker stop -t 30, as the criterion 8 measures it */
async function stop(container, label) {
  const from = Date.now();
  await run(['stop', '-t', '30', container]);
  const seconds = (Date.now() - from) / SECOND;
  const { State: state } = await inspect(container);
  log(`${label}: ${seconds.toFixed(1)} 秒で停止、終了コード ${state.ExitCode}`);
  assert.equal(state.Running, false, `${label}: コンテナが止まっていません`);
  assert.notEqual(state.ExitCode, 137, `${label}: 強制終了(137)になりました`);
  assert.ok(seconds <= 10, `${label}: 停止に ${seconds.toFixed(1)} 秒掛かりました`);
}

function putDocument(name, content) {
  const target = path.join(dataDir, 'files', name);
  fs.writeFileSync(target, content);
  fs.chmodSync(target, 0o644);
}

const portsOf = (config) => config.services.filetto.ports.map(({ host_ip, published, target }) => ({ host_ip, published: String(published), target }));

async function verify() {
  await criterion(1, async () => {
    const { stderr } = await compose(['config', '--format', 'json']);
    assert.equal(stderr.trim(), '', `環境変数なしの compose config が警告を出しました: ${stderr}`);
    assert.deepEqual(portsOf(await composeConfig(cleanEnv)).map((entry) => entry.published), ['8787']);
  });
  await criterion(2, async () => {
    for (const [label, config] of [['環境変数なし', await composeConfig(cleanEnv)], ['ポートを変えたとき', await composeConfig(env)]]) {
      assert.deepEqual(portsOf(config).map((entry) => entry.host_ip), ['127.0.0.1'], label);
      assert.notEqual(config.services.filetto.network_mode, 'host', label);
    }
  });

  assert.equal((await run(['volume', 'inspect', VOLUME], { allowFailure: true })).code === 0, false, `ボリューム ${VOLUME} が残っています`);
  putDocument(NOTE.name, NOTE.content);
  putDocument(IMAGE.name, fs.readFileSync(path.join(CORPUS, IMAGE.from)));
  putDocument(OFFICE.name, fs.readFileSync(path.join(CORPUS, OFFICE.from)));

  log('イメージを作り、中身の無いフォルダで起動します');
  await criterion(1, async () => {
    // Without any environment variable the folder is ./data, which is not in the repository: Docker makes it, empty
    const fresh = path.join(workDir, 'fresh');
    makeWritable(fresh);
    await up({ options: ['--build'], settings: { ...env, FILETTO_DATA: fresh } });
    const response = await get('/');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html\b/i);
  });
  if (results.get(1).length > 0) await showLogs();
  await removeContainers();

  log('文書を置いたフォルダで起動します');
  let id;
  await criterion(1, async () => {
    id = await up();
  });
  if (id === undefined) return;

  await criterion(1, async () => {
    const response = await get('/');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html\b/i);
    const html = await response.text();
    const scripts = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((match) => new URL(match[1], `${origin}/`));
    assert.ok(scripts.length > 0, '画面の HTML が、スクリプトを読み込んでいません');
    for (const script of scripts) assert.equal((await fetch(script)).status, 200, script.href);
  });
  await criterion(2, async () => {
    const bindings = Object.values((await inspect(id)).NetworkSettings.Ports).flatMap((entries) => entries ?? []);
    assert.deepEqual(bindings, [{ HostIp: '127.0.0.1', HostPort: String(port) }]);
  });
  await criterion(3, async () => {
    assert.deepEqual(portsOf(await composeConfig(env)).map((entry) => entry.published), [String(port)]);
    const { entries } = await json('/api/files');
    assert.deepEqual(entries.map((entry) => entry.path).sort(), [IMAGE.name, NOTE.name, OFFICE.name].sort());
  });
  await criterion(6, async () => {
    // The process of the server itself (PID 1), not the user that `docker exec` would get
    const uids = await inside(id, `console.log(JSON.stringify(require('node:fs').readFileSync('/proc/1/status', 'utf8').match(/^Uid:\\s+(.*)$/m)[1].split(/\\s+/).map(Number)))`);
    assert.equal(uids.length, 4);
    assert.ok(uids.every((uid) => uid !== 0), `サーバーのプロセスの uid: ${uids}`);
  });
  await criterion(9, async () => {
    const { Config: config } = JSON.parse((await run(['image', 'inspect', (await inspect(id)).Image])).stdout)[0];
    assert.match((config.Healthcheck?.Test ?? []).join(' '), /\/api\/health/, 'イメージに、/api/health を使う Healthcheck が在りません');
    await waitFor('healthy', id, 3 * MINUTE, async () => {
      const status = (await inspect(id)).State.Health?.Status;
      return status === 'healthy' ? true : undefined;
    });
  });

  await criterion(4, async () => {
    const found = await waitFor('画像の中の文字が検索に出ること', id, 10 * MINUTE, async () => {
      const { result, hits } = await searchImage();
      return hits.length > 0 && result.pending === 0 ? result : undefined;
    });
    assert.equal(found.mode, 'hybrid', '検索のモデルを使っていません');
    assert.equal(found.failed, 0, `読み取れないファイルが在ります: ${JSON.stringify(found.unprocessed)}`);
    const models = await snapshot(id, '/state/derived/models');
    const total = models.reduce((sum, file) => sum + file.size, 0);
    assert.ok(total > 50_000_000, `取得したモデルが見つかりません(${models.length} 件、${total} バイト)`);
    log(`画像の中の文字が検索に出ました。モデル ${models.length} 件、${(total / 1e6).toFixed(0)} MB`);
  });

  await criterion(10, async () => {
    // The search gives the ID of a document. The word is in the text of this one
    const { hits } = await json(`/api/search?q=${encodeURIComponent('高知県')}&limit=100`);
    const document = hits.flatMap((hit) => hit.files).find((file) => file.name === OFFICE.name);
    assert.ok(document !== undefined, `${OFFICE.name} が検索に出ません`);
    const read = async (kind) => {
      const response = await get(`/api/documents/${encodeURIComponent(document.id)}/${kind}`);
      const body = Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, 200, `${kind}: ${body.toString('utf8').slice(0, 300)}`);
      return body;
    };
    const pdf = await read('preview');
    assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
    const picture = await read('thumbnail');
    assert.equal(picture.subarray(1, 4).toString('latin1'), 'PNG');
    const made = await snapshot(id, '/state/derived/previews');
    assert.ok(made.length > 0, '作ったものが残っていません');
    assert.deepEqual(await read('preview'), pdf);
    assert.deepEqual(await read('thumbnail'), picture);
    assert.deepEqual(await snapshot(id, '/state/derived/previews'), made, '2 回目に作り直しています');
  });

  await criterion(7, async () => {
    const onHost = path.join(dataDir, 'files', NOTE.name);
    const original = (await snapshot(id, '/data')).find((file) => file.path === `/data/files/${NOTE.name}`);
    const sameContent = async () => (await snapshot(id, '/data', '/tmp')).filter((file) => file.sha256 === original.sha256);

    const removed = await json(`/api/files?path=${encodeURIComponent(NOTE.name)}`, { method: 'DELETE' });
    assert.equal(removed.originalPath, NOTE.name);
    assert.equal(fs.existsSync(onHost), false, '削除した文書が、文書のフォルダに残っています');
    const inTrash = await sameContent();
    assert.equal(inTrash.length, 1, `削除した文書の実体は 1 つのはずです: ${inTrash.map((file) => file.path)}`);
    assert.ok(inTrash[0].path.startsWith('/data/trash/'), inTrash[0].path);
    assert.equal(inTrash[0].inode, original.inode, 'ゴミ箱の実体は、元のファイルと別のもの(複製)です');
    assert.ok(fs.existsSync(path.join(dataDir, ...inTrash[0].path.split('/').slice(2))), 'ゴミ箱の実体が、渡したフォルダの中に在りません');
    assert.deepEqual((await json('/api/trash')).items.map((item) => [item.id, item.originalPath]), [[removed.id, NOTE.name]]);

    await json(`/api/trash/${encodeURIComponent(removed.id)}/restore`, { method: 'POST' });
    assert.equal(fs.readFileSync(onHost, 'utf8'), NOTE.content);
    const restored = await sameContent();
    assert.deepEqual(restored.map((file) => [file.path, file.inode]), [[original.path, original.inode]]);
    assert.deepEqual((await json('/api/trash')).items, []);
  });

  await criterion(5, async () => {
    const state = async (container) => {
      // Until the restored document is read again, the answer of the search still changes
      const hits = await waitFor('検索の結果', container, 3 * MINUTE, async () => {
        const answer = await searchImage();
        return answer.result.pending === 0 && answer.hits.length > 0 ? answer.hits : undefined;
      });
      return {
        hits: hits.map(({ text, revision, files, location }) => ({ text, revision, files, location })),
        history: (await json('/api/history')).items,
        versions: await json(`/api/versions?path=${encodeURIComponent(NOTE.name)}`),
        models: await snapshot(container, '/state/derived/models'),
      };
    };
    const before = await state(id);
    assert.deepEqual(before.history.map((item) => item.kind), ['restore', 'delete']);
    assert.ok(before.versions.versions.length > 0, '作り直す前に、保管したバージョンが在りません');
    assert.ok(before.models.length > 0, '作り直す前に、モデルが在りません');

    await compose(['down'], { env, show: true });
    const previous = id;
    id = undefined;
    id = await up();
    assert.notEqual(id, previous, 'コンテナが作り直されていません');

    // The text of the picture must be there without reading it again: the first answer already has it
    assert.ok((await searchImage()).hits.length > 0, '作り直した直後の検索に、前に読み取った画像が出ません');
    const after = await state(id);
    for (const part of ['hits', 'history', 'versions']) assert.deepEqual(after[part], before[part], part);
    // A model that was fetched again would have another inode or other times
    assert.deepEqual(after.models, before.models, 'モデルのファイルが置き換わっています');
  });
  if (id === undefined) return;

  await criterion(8, async () => {
    await stop(id, '仕事の無いときの停止');
    for (const name of WORK) putDocument(`work-${name}`, fs.readFileSync(path.join(CORPUS, name)));
    id = await up();
    await waitFor('文書の読み取りの始まり', id, 2 * MINUTE, async () => ((await json('/api/search?q=x')).pending > 0 ? true : undefined));
    // Some seconds of reading, so that the stop meets the work and not its preparation
    await sleep(5 * SECOND);
    const { pending } = await json('/api/search?q=x');
    assert.ok(pending > 0, '停止の前に、文書の読み取りが終わってしまいました(試験の文書を増やす)');
    await stop(id, `文書を読み取っている間(残り ${pending} 件)の停止`);
  });
}

// ---------------------------------------------------------------- start and end

/** On Linux, the user of the container (uid 1000) is not the one who runs this */
function makeWritable(directory) {
  fs.mkdirSync(directory, { recursive: true });
  fs.chmodSync(directory, 0o777);
}

async function showLogs() {
  const { stdout, stderr } = await compose(['logs', '--no-color', '--tail', '60'], { env, allowFailure: true });
  if (`${stdout}${stderr}`.trim() !== '') console.log(`--- コンテナの記録 ---\n${stdout}${stderr}---`);
}

async function removeContainers() {
  await compose(['down', '-v', '--remove-orphans', '-t', '5'], { env, allowFailure: true });
}

let cleaning;
function cleanUp() {
  cleaning ??= (async () => {
    log('試験のコンテナ・ボリューム・一時フォルダを消します');
    await removeContainers();
    if (workDir === undefined) return;
    try {
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // On Linux, what the container made belongs to its user: only root of a container can remove it
      const script = `const fs = require('node:fs'); for (const name of fs.readdirSync('/data')) fs.rmSync('/data/' + name, { recursive: true, force: true })`;
      await run(['run', '--rm', '--network', 'none', '--user', '0', '--mount', `type=bind,source=${workDir},target=/data`, '--entrypoint', 'node', 'filetto', '-e', script]);
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  })();
  return cleaning;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    cleanUp().finally(() => process.exit(1));
  });
}

let aborted;
try {
  workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'filetto-verify-')));
  dataDir = path.join(workDir, 'data');
  for (const directory of [dataDir, path.join(dataDir, 'files'), path.join(dataDir, 'trash')]) makeWritable(directory);
  env = { ...cleanEnv, FILETTO_DATA: dataDir, FILETTO_PORT: String(port) };
  // What a run that was killed may have left
  await removeContainers();
  await verify();
} catch (error) {
  aborted = error;
  log(`試験を続けられません: ${error.message}`);
} finally {
  if (aborted !== undefined || [...results.values()].some((failures) => failures.length > 0)) {
    await showLogs();
  }
  try {
    await cleanUp();
  } catch (error) {
    aborted ??= error;
    log(`片付けに失敗しました: ${error.message}`);
  }
}

let failed = aborted !== undefined;
console.log('');
for (const [number, title] of Object.entries(TITLES)) {
  const failures = results.get(Number(number)) ?? ['前の段階の失敗で、確かめられませんでした'];
  if (failures.length > 0) failed = true;
  console.log(`基準 ${number} ${failures.length === 0 ? '通過' : '失敗'}: ${title}${failures.map((reason) => `\n    ${reason}`).join('')}`);
}
log(failed ? '失敗が在ります' : 'すべて通過しました');
process.exitCode = failed ? 1 : 0;
