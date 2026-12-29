import { deflateRawSync, inflateRawSync } from 'node:zlib';

/** JSON にできる値を、圧縮して持つ(派生物は、位置などの繰り返しが多く、そのままでは原本に近い大きさになる) */
export function pack(value: unknown): Uint8Array {
  return new Uint8Array(deflateRawSync(JSON.stringify(value)));
}

export function unpack(packed: Uint8Array): unknown {
  return JSON.parse(inflateRawSync(packed).toString('utf8'));
}
