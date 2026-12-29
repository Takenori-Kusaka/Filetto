// 埋め込みと OCR のモデルを、引数のディレクトリへ取得する(在れば取得しない)。製品の起動のときと同じ関数を使う。
// ビルドした dist/ が要る(npm run build)
import * as fs from 'node:fs';
import path from 'node:path';
import { ensureModelFiles, loadModelManifest } from '../../dist/embed/index.js';
import { openExtractor } from '../../dist/extract/index.js';

const modelPath = path.resolve(process.argv[2] ?? '.models');
const files = await ensureModelFiles({ modelPath, manifest: loadModelManifest() });
if (files.status !== 'ready') throw new Error(files.message);
const extractor = openExtractor({ concurrency: 1, timeoutMs: 300_000, ocrModelPath: path.join(modelPath, 'ocr') });
const warmup = await extractor.extract({ name: 'warmup.png', content: fs.readFileSync(new URL('../../config/ocr-warmup.png', import.meta.url)) });
await extractor.close();
if (warmup.status === 'failed') throw new Error(`OCR のモデルを取得できません: ${warmup.message}`);
console.log(`offline: モデルをそろえました(新しく取得した埋め込みのファイル ${files.downloaded.length} 件)`);
