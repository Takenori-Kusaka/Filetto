/** 文を埋め込みのベクトルにする(F-002 基準19)。計算は子プロセスで行い、落ちたら次の呼び出しで起こし直す */
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ModelManifest } from './model-files.js';
import type { EmbedRequest, EmbedResponse } from './protocol.js';

export interface Embedder {
  readonly dimensions: number;
  /** 長さ 1 にそろえたベクトル。渡した順。失敗すると EmbedderError */
  embedPassages(texts: readonly string[]): Promise<readonly Float32Array[]>;
  embedQuery(text: string): Promise<Float32Array>;
  readonly versions: Readonly<Record<string, string>>;
  /** 子プロセスを止める */
  close(): Promise<void>;
}

export class EmbedderError extends Error {
  constructor(message: string) {
    super(`埋め込みを計算できません: ${message}`);
    this.name = 'EmbedderError';
  }
}

interface Waiting {
  readonly resolve: (vectors: readonly Float32Array[]) => void;
  readonly reject: (error: EmbedderError) => void;
}

interface Worker {
  readonly child: ChildProcess;
  readonly waiting: Map<number, Waiting>;
  readonly exited: Promise<void>;
}

/** ビルドした JS が在ればそれを、無ければ(ソースのまま動かすとき)TypeScript を起こす */
function workerPath(): string {
  const built = fileURLToPath(new URL('./worker.js', import.meta.url));
  return fs.existsSync(built) ? built : fileURLToPath(new URL('./worker.ts', import.meta.url));
}

/** 取得元の URL に含まれる版(コミット)の先頭 */
function revisionOf(manifest: ModelManifest): string {
  return /[0-9a-f]{40}/.exec(manifest.baseUrl)?.[0].slice(0, 8) ?? 'unknown';
}

export function openEmbedder(options: { readonly directory: string; readonly manifest: ModelManifest; readonly onWorkerStart?: (pid: number) => void }): Embedder {
  const { manifest } = options;
  let worker: Worker | undefined;
  let nextId = 1;
  let closed = false;

  const start = (): Worker => {
    const child = fork(workerPath(), [options.directory, String(manifest.maximumTokens)], {
      serialization: 'advanced',
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let settle: () => void = () => undefined;
    const started: Worker = { child, waiting: new Map(), exited: new Promise((resolve) => (settle = resolve)) };
    if (child.pid !== undefined) options.onWorkerStart?.(child.pid);
    const onGone = (message: string): void => {
      if (worker === started) worker = undefined;
      for (const { reject } of started.waiting.values()) reject(new EmbedderError(message));
      started.waiting.clear();
      settle();
    };
    child.on('message', (response: EmbedResponse) => {
      const waiting = started.waiting.get(response.id);
      started.waiting.delete(response.id);
      if (response.ok) waiting?.resolve(response.vectors);
      else waiting?.reject(new EmbedderError(response.message));
    });
    child.once('exit', (code, signal) => onGone(`計算のプロセスが終了しました(${signal ?? `終了コード ${code}`})`));
    child.once('error', (error) => onGone(`計算のプロセスを使えません: ${error.message}`));
    return started;
  };

  const embed = (texts: readonly string[]): Promise<readonly Float32Array[]> => {
    if (closed) return Promise.reject(new EmbedderError('閉じられています'));
    if (texts.length === 0) return Promise.resolve([]);
    const target = (worker ??= start());
    const request: EmbedRequest = { id: nextId++, texts };
    return new Promise((resolve, reject) => {
      target.waiting.set(request.id, { resolve, reject });
      target.child.send(request, (error) => {
        if (error === null || !target.waiting.delete(request.id)) return;
        reject(new EmbedderError(`計算のプロセスへ渡せません: ${error.message}`));
      });
    });
  };

  return Object.freeze({
    dimensions: manifest.dimensions,
    versions: Object.freeze({ embedding: `${manifest.name}@${revisionOf(manifest)}` }),
    embedPassages: (texts: readonly string[]) => embed(texts.map((text) => manifest.passagePrefix + text)),
    async embedQuery(text: string): Promise<Float32Array> {
      const [vector] = await embed([manifest.queryPrefix + text]);
      if (vector === undefined) throw new EmbedderError('結果がありません');
      return vector;
    },
    async close(): Promise<void> {
      closed = true;
      const current = worker;
      if (current === undefined) return;
      current.child.kill('SIGKILL');
      await current.exited;
    },
  });
}
