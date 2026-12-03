#!/usr/bin/env node
// Writes a realistic local media fixture for measuring preview/publish image handling
// (MEASUREMENT ONLY; no store or network access):
//
//   node tools/perf/media-fixture.mjs <out-dir>
//
// <out-dir>/content: 73 Markdown pages referencing 250 generated images (80 % PNG,
// 20 % JPEG, ~0.04-6 MB, ~330 MB in all, deterministic), <out-dir>/frontend: the
// repository's components/scripts/styles committed in their own Git repository, and
// <out-dir>/foliwake.config.json: one site on the local SeaweedFS store (`pnpm store:up`)
// with a fresh bucket. Then, with FOLIWAKE_CONFIG=<out-dir>/foliwake.config.json:
// `foliwake init --wait` once, and `FOLIWAKE_TIMINGS_FILE=<file> foliwake preview`.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (!process.argv[2]) throw new Error('usage: node tools/perf/media-fixture.mjs <out-dir>');
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.resolve(process.argv[2]);
const sharp = createRequire(path.join(REPO, 'package.json'))('sharp');
const PAGES = 73;
const IMAGES = 250;

let seed = 12345;
const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;

// Screenshot-like PNGs (gradients, flat blocks, little noise) and photo-like JPEGs.
async function image(i) {
  const png = i % 5 !== 0;
  const width = png ? 900 + Math.floor(random() * 1300) : 1600 + Math.floor(random() * 1400);
  const height = Math.floor(width * (0.55 + random() * 0.3));
  const noise = png ? Math.floor(random() * 4) : 12;
  const raw = Buffer.alloc(width * height * 3);
  const a = random() * 255;
  const b = random() * 255;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const block = ((x >> 6) + (y >> 6)) & 1;
      raw[o] = (a + x / 8 + block * 40 + random() * noise) & 255;
      raw[o + 1] = (b + y / 8 + random() * noise) & 255;
      raw[o + 2] = ((png ? block * 60 + (y >> 4) : (x ^ y) / 16) + random() * noise) & 255;
    }
  }
  const pixels = sharp(raw, { raw: { width, height, channels: 3 } });
  const bytes = png ? await pixels.png({ compressionLevel: 6 }).toBuffer() : await pixels.jpeg({ quality: 85 }).toBuffer();
  return { name: `img-${String(i).padStart(3, '0')}.${png ? 'png' : 'jpg'}`, bytes };
}

await mkdir(path.join(OUT, 'content/images'), { recursive: true });
let total = 0;
const names = [];
for (let i = 0; i < IMAGES; i++) {
  const { name, bytes } = await image(i);
  total += bytes.length;
  names.push(name);
  await writeFile(path.join(OUT, 'content/images', name), bytes);
}
for (let p = 0; p < PAGES; p++) {
  const sections = names
    .filter((_, i) => i % PAGES === p)
    .map((name, k) => `## Section ${k + 1}\n\nSome text for section ${k + 1} of page ${p}.\n\n![Figure ${k + 1}](images/${name})\n`);
  await writeFile(path.join(OUT, 'content', `page-${p}.md`), `---\nid: page-${p}\npath: /page-${p}\ntitle: Page ${p}\n---\n\n# Page ${p}\n\n${sections.join('\n')}`);
}

const frontend = path.join(OUT, 'frontend');
await mkdir(frontend, { recursive: true });
for (const dir of ['components', 'scripts', 'styles']) await cp(path.join(REPO, dir), path.join(frontend, dir), { recursive: true });
const git = (...args) => execFileSync('git', ['-C', frontend, ...args], { stdio: 'ignore' });
git('init', '-b', 'main');
git('add', '-A');
git('-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', 'commit', '-m', 'Frontend');

const site = {
  id: 'bench',
  code: { root: './frontend', repository: null },
  sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
  storage: { endpoint: 'http://127.0.0.1:8333', bucket: `bench-media-${Date.now()}` },
  stateDir: './.foliwake',
  liveHosts: ['bench.localhost'],
  previewBaseHost: 'preview.bench.localhost',
};
await writeFile(path.join(OUT, 'foliwake.config.json'), `${JSON.stringify({ version: 1, listeners: { livePort: 18080, previewPort: 18081 }, sites: [site] }, null, 2)}\n`);
console.log(JSON.stringify({ pages: PAGES, images: IMAGES, totalMiB: Number((total / 1048576).toFixed(1)) }));
