// Block example tests: a disposable site made from create-foliwake's starter
// (the `examples` template: note, steps, quiz with JavaScript), written to a
// temporary folder, plus a small PNG for image fields.
import '../isolate-ledger.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';

import { projectFiles } from 'create-foliwake';

const SITE_DEFAULT_BLOCKS_V3 = 'version: 1\nauthoring: blocks-v3\n';

export async function starterSite({ template = 'examples', react = false } = {}) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-blocks-'));
  for (const file of await projectFiles({ template, target: path.join(cwd, 'site'), siteId: null, react })) {
    const absolute = path.join(cwd, ...file.path.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, file.bytes);
  }
  const write = async (relative, text) => {
    await mkdir(path.dirname(path.join(cwd, relative)), { recursive: true });
    await writeFile(path.join(cwd, relative), text);
  };
  // create-foliwake's site.yaml names no `authoring` default (each page names its dialect); these tests read the
  // starter's pages and examples with the site-wide default blocks-v3.
  await write('site.yaml', SITE_DEFAULT_BLOCKS_V3);
  return { cwd, write, remove: () => rm(cwd, { recursive: true, force: true }) };
}

/** A 40×20 PNG. */
export function png() {
  return sharp({ create: { width: 40, height: 20, channels: 3, background: '#3366cc' } }).png().toBuffer();
}

/** A block with an optional image field, for image examples. */
export const FIGURE_DEFINITION = JSON.stringify({ label: { en: 'Figure', ru: 'Рисунок' }, fields: [{ name: 'image', type: 'image' }, { name: 'caption', type: 'text', min: 0 }] });
