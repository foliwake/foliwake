// Synthetic pages and images, deterministic in (seed, page, revision): the same inputs give the same bytes.
// A page carries a revision marker ("Revision r<rev> of <id>.") that delivery checks look for, and, when it
// has an image, a small PNG unique to that revision, so every revision of such a page lists a new media key.
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

import { randomOf } from './random.mjs';

const WORDS = (
  'river stone signal lane bridge window marker harbour lantern meadow orbit ledger canvas summit ' +
  'thread anchor beacon cedar delta ember fable garnet harvest island juniper kettle lumen mosaic'
).split(' ');
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** The marker a delivered page must contain for revision `rev`. */
export const markerOf = (id, rev) => `Revision r${rev} of ${id}.`;

/** The page's folder-relative Markdown file and its image file. */
export const pageFile = (page) => `${page.folder}/${page.id}.md`;
export const imageFile = (page, rev) => `${page.folder}/media/${page.id}-r${rev}.png`;

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, check]);
}

/** A valid 2 x 2 RGB PNG whose pixels come from a hash of `key`: distinct keys give distinct images. */
export function pngOf(key) {
  const pixels = createHash('sha256').update(key).digest();
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(2, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.concat([Buffer.from([0]), pixels.subarray(0, 6), Buffer.from([0]), pixels.subarray(6, 12)]);
  const parts = [pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))];
  return Buffer.concat([PNG_SIGNATURE, ...parts]);
}

function paragraph(random, words) {
  const out = [];
  for (let i = 0; i < words; i++) out.push(random.pick(WORDS));
  return `${out.join(' ')}.`;
}

/** The Markdown of `page` at revision `rev`. */
export function markdownOf(seed, page, rev) {
  const random = randomOf(`${seed}/page/${page.id}/${rev}`);
  const paragraphs = [];
  for (let i = 0; i < page.paragraphs; i++) paragraphs.push(paragraph(random, random.int(6, 24)));
  const image = page.image ? [`![Image ${page.id} r${rev}](./media/${page.id}-r${rev}.png)`, ''] : [];
  const front = [
    '---',
    `id: ${page.id}`,
    `path: ${page.path}`,
    `title: Page ${page.id}`,
    'authoring: blocks-v3',
    '---',
  ];
  return [...front, '', `# Page ${page.id}`, '', markerOf(page.id, rev), '', ...image, ...paragraphs, ''].join('\n');
}

/** The files of a push for the folder state `folder` (Map id → { page, rev }): [{ path, data (base64) }]. */
export function pushFilesOf(seed, folder) {
  const files = [];
  for (const { page, rev } of folder.values()) {
    files.push({ path: pageFile(page), data: Buffer.from(markdownOf(seed, page, rev)).toString('base64') });
    if (page.image)
      files.push({ path: imageFile(page, rev), data: pngOf(`${seed}/${page.id}/${rev}`).toString('base64') });
  }
  return files;
}

/** The bytes and files one page contributes to a push at revision `rev`. */
function pageCost(seed, page, rev) {
  const markdown = Buffer.byteLength(markdownOf(seed, page, rev));
  const image = page.image ? pngOf(`${seed}/${page.id}/${rev}`).length : 0;
  return { bytes: markdown + image, files: page.image ? 2 : 1 };
}

/** The largest push of a plan: the folder after every operation, tracked page by page. */
export function largestPush(plan) {
  const costs = new Map();
  let bytes = 0;
  let files = 0;
  const set = (page, rev) => {
    const old = costs.get(page.id);
    const cost = pageCost(plan.seed, page, rev);
    bytes += cost.bytes - (old?.bytes ?? 0);
    files += cost.files - (old?.files ?? 0);
    costs.set(page.id, cost);
  };
  const pages = new Map(plan.pages.map((page) => [page.id, page]));
  for (const page of plan.pages) set(page, 1);
  let largest = { bytes, files, index: 0 };
  for (const op of plan.ops) {
    for (const edit of op.edits ?? []) {
      if (edit.page) pages.set(edit.id, edit.page);
      set(pages.get(edit.id), edit.rev);
    }
    if (bytes > largest.bytes || files > largest.files) largest = { bytes, files, index: op.index };
  }
  return largest;
}
