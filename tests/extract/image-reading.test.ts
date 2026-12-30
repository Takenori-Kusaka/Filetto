import { describe, expect, it } from 'vitest';
import { readImage } from '../../src/extract/image-reading.js';
import type { ImageReading, RawDocument, RawLine } from '../../src/extract/protocol.js';

type Result = Awaited<ReturnType<Parameters<typeof readImage>[0]>>;

// 量(確かさ × 字数)の境目が誤差で揺れないように、確かさは 0.5・0.75・1 を使う。0.85 と 0.84 は、確かさの境目だけに使う。
const TURN = { degrees: 90, width: 1000, height: 600 };

function line(confidence: number | undefined, length: number, points: readonly number[] | null = null): RawLine {
  return { text: '字'.repeat(length), points, ...(confidence === undefined ? {} : { confidence }) };
}

function read(lines: readonly RawLine[], extra: Partial<RawDocument> = {}): Result {
  const document: RawDocument = {
    content: lines.map(({ text }) => text).join('\n'),
    usedOcr: true,
    blocks: [],
    sheets: [],
    lines,
    pdfPages: [],
    ...extra,
  };
  return { id: 1, ok: true, document } as Result;
}

const FAILED = { id: 1, ok: false, message: '読めない' } as Result;

/** 読み方ごとに決めた結果を返す偽の read で読み、呼ばれた読み方の並びと、返った結果を返す */
async function run(results: Partial<Record<ImageReading, Result>>): Promise<{ calls: ImageReading[]; result: Result }> {
  const calls: ImageReading[] = [];
  const result = await readImage(async (reading) => {
    calls.push(reading);
    const found = results[reading];
    if (found === undefined) throw new Error(`読まないはずの読み方: ${reading}`);
    return found;
  });
  return { calls, result };
}

function linesOf(result: Result): readonly RawLine[] {
  if (!result.ok) throw new Error('読み取りに失敗した');
  return result.document.lines;
}

// 1 回目: 確かさ 0.5、量 8(16 字)。
const FIRST = read([line(0.5, 16)]);
const FIRST_TURNED = read([line(0.5, 16)], { turn: TURN });
// 採れる読み直し: 確かさ 1、量 9。字数は 1 回目より少ない。
const BETTER = read([line(1, 9)]);

describe('画像の読み方を選ぶ(readImage)', () => {
  it.each<[string, Result]>([
    ['失敗した', FAILED],
    ['行が無い', read([], { turn: TURN })],
    ['確かさがちょうど 0.85 の', read([line(0.85, 4)], { turn: TURN })],
    ['確かさが 0.85 を超える', read([line(1, 4)], { turn: TURN })],
    // 字数で重みを付けた平均なら 0.85 を下回る。
    ['行ごとの確かさの平均が 0.85 以上の', read([line(0.75, 20), line(1, 1)], { turn: TURN })],
  ])('DF-004 %sときは、読み直さずに 1 回目の結果を返す', async (_, first) => {
    const { calls, result } = await run({ auto: first, 'as-is': BETTER, mirrored: BETTER });

    expect(calls).toEqual(['auto']);
    expect(result).toEqual(first);
  });

  it.each<[string, readonly RawLine[]]>([
    ['0.85 をわずかに下回る', [line(0.84, 4)]],
    // 字数で重みを付けた平均なら 0.85 を上回る。
    ['行ごとの平均で 0.85 を下回る', [line(1, 4), line(0.5, 1)]],
    ['無い行を 0 と数えて 0.85 を下回る', [line(1, 4), line(undefined, 1)]],
  ])('DF-004 確かさが%sときは、読み直す', async (_, lines) => {
    const { calls, result } = await run({ auto: read(lines), mirrored: BETTER });

    expect(calls).toEqual(['auto', 'mirrored']);
    expect(result).toEqual(BETTER);
  });

  it('DF-004 向きを直していたときは、回さない読み方を先に試し、採ったら左右を入れ替えて読まない', async () => {
    const { calls, result } = await run({ auto: FIRST_TURNED, 'as-is': BETTER, mirrored: read([line(1, 50)]) });

    expect(calls).toEqual(['auto', 'as-is']);
    expect(result).toEqual(BETTER);
  });

  it.each<[string, Result]>([
    ['無い', FIRST],
    ['null の', read([line(0.5, 16)], { turn: null })],
  ])('DF-004 turn が%sときは、左右を入れ替えた読み方だけを試す', async (_, first) => {
    const { calls, result } = await run({ auto: first, 'as-is': read([line(1, 50)]), mirrored: BETTER });

    expect(calls).toEqual(['auto', 'mirrored']);
    expect(result).toEqual(BETTER);
  });

  // 1 回目の量は 8。
  it.each<[string, Result]>([
    ['失敗した', FAILED],
    ['行が無い', read([])],
    ['確かさが 0.85 をわずかに下回る', read([line(0.84, 100)])],
    ['行ごとの確かさの平均が 0.85 を下回る', read([line(1, 100), line(0.5, 1)])],
    ['確かさの無い行を 0 と数えて 0.85 を下回る', read([line(1, 100), line(undefined, 1)])],
    ['読めた量が 1 回目と等しい', read([line(1, 8)])],
    ['読めた量が 1 回目より少ない', read([line(1, 7)])],
    // 量は 1 + 6.75 = 7.75。確かさの平均 × 字数の合計なら 8.75 になる。
    ['行ごとに掛けて足した量が 1 回目より少ない', read([line(1, 1), line(0.75, 9)])],
    // 確かさの平均は 0.875、量は 7。
    ['確かさの無い行を量に数えずに 1 回目より少ない', read([...Array.from({ length: 7 }, () => line(1, 1)), line(undefined, 100)])],
  ])('DF-004 %s読み直しは採らず、次の読み方へ進む', async (_, rejected) => {
    const next = await run({ auto: FIRST_TURNED, 'as-is': rejected, mirrored: BETTER });
    expect(next.calls).toEqual(['auto', 'as-is', 'mirrored']);
    expect(next.result).toEqual(BETTER);

    const none = await run({ auto: FIRST_TURNED, 'as-is': rejected, mirrored: rejected });
    expect(none.calls).toEqual(['auto', 'as-is', 'mirrored']);
    expect(none.result).toEqual(FIRST_TURNED);
  });

  it.each<[string, Result, Result]>([
    ['確かさがちょうど 0.85 の', FIRST, read([line(0.85, 20)])],
    // どの行も 1 回目の量に届かず、足すと 9 になる。
    ['行ごとの量の合計が 1 回目より多い', FIRST, read([line(1, 3), line(1, 3), line(1, 3)])],
    ['1 回目に確かさの無い行が在り、その分を量に数えない', read([line(undefined, 100)]), read([line(1, 1)])],
  ])('DF-004 %s読み直しは採る', async (_, first, retry) => {
    const { calls, result } = await run({ auto: first, mirrored: retry });

    expect(calls).toEqual(['auto', 'mirrored']);
    expect(result).toEqual(retry);
  });

  it('DF-004 左右を入れ替えた読み方だけを試して採らなければ、1 回目の結果を返す', async () => {
    const { calls, result } = await run({ auto: FIRST, mirrored: read([line(1, 8)]) });

    expect(calls).toEqual(['auto', 'mirrored']);
    expect(result).toEqual(FIRST);
  });

  it('DF-004 採った結果に mirroredWidth が在れば、points の x だけを左右に戻す', async () => {
    const mirrored = read(
      [line(1, 9, [100, 20, 300, 21, 301, 50, 102, 51]), line(1, 3, null), line(1, 2, [0, 70, 640, 71, 639, 90, 1, 91])],
      { mirroredWidth: 640 },
    );
    const before = structuredClone(mirrored);
    const { calls, result } = await run({ auto: FIRST, mirrored });

    expect(calls).toEqual(['auto', 'mirrored']);
    expect(linesOf(result)).toEqual([
      line(1, 9, [540, 20, 340, 21, 339, 50, 538, 51]),
      line(1, 3, null),
      line(1, 2, [640, 70, 0, 71, 1, 90, 639, 91]),
    ]);
    expect(mirrored).toEqual(before);
  });

  it('DF-004 採った結果に mirroredWidth が無ければ、points を直さない', async () => {
    const asIs = read([line(1, 9, [100, 20, 300, 21, 301, 50, 102, 51]), line(1, 3, null)]);
    const { calls, result } = await run({ auto: FIRST_TURNED, 'as-is': asIs });

    expect(calls).toEqual(['auto', 'as-is']);
    expect(result).toEqual(asIs);
  });
});
