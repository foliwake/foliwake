// Pages with closed blocks for the content tests: a photography club's site blocks, and a page compiled from its text.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';

const title = { name: 'title', type: 'heading', level: 3, min: 0, max: 1 };
const text = { name: 'text', type: 'text', min: 1, max: null };
const picture = { name: 'picture', type: 'image', min: 0, max: 1 };

export const CLUB_BLOCKS = {
  note: { fields: [title, text], variants: { '': { en: 'Note' }, wide: { en: 'Wide note' } } },
  explanation: { fields: [title, text, picture] },
  invite: { fields: [text] },
  anything: { argument: { name: 'scene', pattern: '^.{1,40}$' }, fields: [text] },
};
export const CLUB_PACK = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: CLUB_BLOCKS })).pack;
assert.ok(CLUB_PACK);

export const READERS = { right: 'club.read' };
export const V3 = 'authoring: blocks-v3\n';

export const block = (opener, ...content) => [opener, ...content, ':::'].join('\n\n');

/** Runs `run` with a content folder that has the page `p.md` of `body`, and `files` (path → bytes) beside it. */
export async function withPage(body, { front = V3, files = {} }, run) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'fw-closed-'));
  try {
    await mkdir(path.join(cwd, 'content'), { recursive: true });
    await writeFile(path.join(cwd, 'content', 'p.md'), `---\nid: p\npath: /p\ntitle: P\n${front}---\n# T\n\n${body}\n`);
    for (const [name, bytes] of Object.entries(files)) await writeFile(path.join(cwd, 'content', name), bytes);
    return await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** How a sync maps the page `p` that its source made of a document. */
const OF_A_DOCUMENT = { kind: 'assigned', pageId: 'p', isConverted: true };

/**
 * The page compiled with the club's blocks; `readers` null: by a site without them; `ofDocument`: as its source made it
 * of a document. `options`: of buildSite.
 */
export async function compiled(body, { front, files, readers = READERS, soft = false, ofDocument, ...options } = {}) {
  const siteBlocks = { pack: CLUB_PACK, soft };
  return withPage(body, { front, files }, async (cwd) => {
    const { pages } = await buildSite({
      cwd,
      siteBlocks,
      ...(readers ? { readers } : {}),
      ...(ofDocument ? { mapper: () => OF_A_DOCUMENT } : {}),
      ...options,
    });
    return pages[0];
  });
}

/** `code @line:column` of every diagnostic, the line counted in the body (1 is its first line). */
export function found({ diagnostics }, front = V3) {
  const before = 7 + front.split('\n').length - 1;
  return diagnostics.map(({ code, line, column }) => `${code} @${line - before}:${column}`);
}
