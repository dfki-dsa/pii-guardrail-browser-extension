#!/usr/bin/env node

// Downloads and gzips the three official Apache-2.0 `tessdata_fast` OCR models
// covering all 24 official EU languages (22 Latin-script + Greek + Bulgarian):
//   - script/Latin.traineddata -> generated/models/ocr/Latin.traineddata.gz
//   - ell.traineddata          -> generated/models/ocr/ell.traineddata.gz
//   - bul.traineddata          -> generated/models/ocr/bul.traineddata.gz

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BASE_URL = 'https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main';
const OUT_DIR = path.resolve(__dirname, '..', 'generated', 'models', 'ocr');

const OCR_ASSETS = [
  { name: 'Latin.traineddata.gz', remotePath: 'script/Latin.traineddata' },
  { name: 'ell.traineddata.gz', remotePath: 'ell.traineddata' },
  { name: 'bul.traineddata.gz', remotePath: 'bul.traineddata' },
];

async function downloadAndGzip(asset, force) {
  const dest = path.join(OUT_DIR, asset.name);
  if (!force && fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    console.log(`[prepare:ocr] already present: ${asset.name} (${(fs.statSync(dest).size / 1024).toFixed(1)} KiB)`);
    return;
  }

  const url = `${BASE_URL}/${asset.remotePath}`;
  console.log(`[prepare:ocr] downloading ${url} ...`);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  }
  const raw = Buffer.from(await res.arrayBuffer());
  if (raw.length < 100_000) {
    throw new Error(`Unexpectedly small traineddata for ${asset.name}: ${raw.length} bytes`);
  }
  const compressed = zlib.gzipSync(raw, { level: 9 });
  fs.writeFileSync(dest, compressed);
  console.log(
    `[prepare:ocr] wrote ${asset.name} (${(compressed.length / 1024).toFixed(1)} KiB from ${(raw.length / 1024).toFixed(1)} KiB)`
  );
}

async function main() {
  const force = process.argv.includes('--force');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const asset of OCR_ASSETS) {
    await downloadAndGzip(asset, force);
  }
  console.log(`[prepare:ocr] ready in ${OUT_DIR}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[prepare:ocr] error:', err);
    process.exitCode = 1;
  });
}

module.exports = { OCR_ASSETS, OUT_DIR };
