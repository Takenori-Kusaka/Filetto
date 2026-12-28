/**
 * 埋め込みの子プロセス。ONNX Runtime(ネイティブの部品)を、サーバーとも抽出とも別のプロセスで動かす(ADR-0009 決定4)。
 * 引数: モデルのディレクトリ、トークンの上限。手元のファイルだけを読み、外部へ接続しない
 */
import * as fs from 'node:fs';
import path from 'node:path';
import { Tokenizer } from '@huggingface/tokenizers';
import * as ort from 'onnxruntime-node';
import type { EmbedRequest, EmbedResponse } from './protocol.js';

/** まとめて計算する文の数。増やすとメモリを使う */
const BATCH = 8;

const [directory = '', limit = '512'] = process.argv.slice(2);
const maximumTokens = Number(limit);

const readJson = (name: string): object => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')) as object;

const loaded = (async () => {
  const tokenizer = new Tokenizer(readJson('tokenizer.json'), readJson('tokenizer_config.json'));
  const session = await ort.InferenceSession.create(path.join(directory, 'onnx', 'model.onnx'));
  return { tokenizer, session };
})();
// 使うときに、呼び出しごとの失敗として返す
loaded.catch(() => undefined);

/** 上限を超える文は、末尾の印(文の終わり)を残して切り捨てる */
function truncate(ids: readonly number[]): readonly number[] {
  return ids.length <= maximumTokens ? ids : [...ids.slice(0, maximumTokens - 1), ids[ids.length - 1] as number];
}

/** トークンごとの値を平均し、長さ 1 にそろえる */
async function embedBatch(texts: readonly string[]): Promise<Float32Array[]> {
  const { tokenizer, session } = await loaded;
  const encoded = texts.map((text) => truncate(tokenizer.encode(text).ids));
  const width = Math.max(...encoded.map((ids) => ids.length));
  const inputIds = new BigInt64Array(texts.length * width);
  const attention = new BigInt64Array(texts.length * width);
  encoded.forEach((ids, row) => {
    ids.forEach((id, column) => {
      inputIds[row * width + column] = BigInt(id);
      attention[row * width + column] = 1n;
    });
  });
  const shape = [texts.length, width];
  const output = await session.run({ input_ids: new ort.Tensor('int64', inputIds, shape), attention_mask: new ort.Tensor('int64', attention, shape) });
  const hidden = output['last_hidden_state'];
  if (hidden === undefined) throw new Error('モデルの出力に last_hidden_state がありません');
  const values = hidden.data as Float32Array;
  const dimensions = hidden.dims[2] as number;
  return encoded.map((ids, row) => {
    const vector = new Float32Array(dimensions);
    for (let column = 0; column < ids.length; column += 1) {
      const offset = (row * width + column) * dimensions;
      for (let k = 0; k < dimensions; k += 1) vector[k] = (vector[k] as number) + (values[offset + k] as number);
    }
    const length = Math.hypot(...vector);
    return vector.map((value) => value / length);
  });
}

const send = (response: EmbedResponse): void => {
  process.send?.(response);
};

process.on('message', (request: EmbedRequest) => {
  (async () => {
    const vectors: Float32Array[] = [];
    for (let from = 0; from < request.texts.length; from += BATCH) vectors.push(...(await embedBatch(request.texts.slice(from, from + BATCH))));
    send({ id: request.id, ok: true, vectors });
  })().catch((error: unknown) => send({ id: request.id, ok: false, message: error instanceof Error ? error.message : String(error) }));
});
// サーバーが落ちたら、残らずに終わる
process.on('disconnect', () => process.exit(0));
