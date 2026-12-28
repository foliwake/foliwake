// A working folder with drafts of pictures and a server that answers about a few items, for the tests of
// media-catalog.md §6.3. Not a test file: the tests import it.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { page, picture } from './asset-site.js';

export const DRAFTS = '.foliwake/drafts';
export const ID = `as_${'1'.repeat(20)}`;

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const png = (width, red = 9) => picture(width, 30, { r: red, g: 0, b: 0 });

export async function write(folder, file, bytes) {
  const at = path.join(folder, file);
  await mkdir(path.dirname(at), { recursive: true });
  await writeFile(at, bytes);
  return at;
}
export const draft = (folder, file, bytes) => write(folder, `${DRAFTS}/${file}`, bytes);
export const writePage = (folder, id, body, fields) => write(folder, `content/${id}.md`, page(id, body, fields));

/** An item at `at` whose versions have these bytes, the last one the current. `history`: whether a server tells them. */
export function itemOf(
  versions,
  {
    at = 'signs/arm',
    width = 40,
    alt = 'An arm.',
    history = true,
    complete = true,
    isTrashed = false,
    kind = 'image',
  } = {},
) {
  const files = versions.map((bytes, i) => ({ n: i + 1, sha256: sha256(bytes), ext: 'png' }));
  const { n, ...file } = files.at(-1);
  const version = { ...file, kind, bytes: versions.at(-1).length, class: 'private' };
  const told = { id: ID, path: at, n, version, alt, isTrashed, size: { width, height: 30 } };
  const versionFields = { versions: files, versionsComplete: complete };
  return { bytes: versions.at(-1), told, history: history ? versionFields : {} };
}

/**
 * Who answers, as `state` says at each request: `items` by name; `refuses`: the error in place of an answer; `unasked`:
 * the folder is not linked. `asked` collects the questions.
 */
export const linkTo = (state) => async () => {
  if (state.unasked) return { kind: 'unasked', why: 'This folder is not linked to a site.', fix: 'Link it.' };
  return { kind: 'server', server: serverOf(state) };
};

const serverOf = (state) => ({
  title: 'https://cms.test',
  signIn: state.signIn ?? '',
  firstRequest: (names) => names,
  async resolve(names, { versions }) {
    state.asked = [...(state.asked ?? []), { names, versions }];
    if (state.refuses) throw state.refuses;
    const told = (name) => {
      const item = state.items?.[name];
      return item ? { ...item.told, ...(versions ? item.history : {}) } : null;
    };
    return {
      names: names.map((name) => ({ name, item: told(name), near: [] })),
      maxBytes: state.maxBytes ?? 1_000_000,
    };
  },
  async original({ id }) {
    return Object.values(state.items).find(({ told }) => told.id === id).bytes;
  },
});
