// The pictures a site's code ships for its collections (docs/contracts/structured-content.md §5.3): files under
// `collections/<name>/`, named by a `file` field with `"from": "code"`. Trusted as code is, and shown as reference
// images are: from a working tree at their release path, from a code release at their content address under
// `media/`, so they are served with the headers of code pictures.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { referenceMediaKey } from '../publish/compilation-code.js';
import type { CodePictures } from './page-entities.js';
import { isCodePicture } from './site-code.js';

/** Files of one folder walked at most: a picture folder is site code, not a media library. */
const MAX_PICTURES = 20_000;

type Digest = `sha256:${string}`;

/** The pictures of a stored code release: its listed files under `collections/`, served from `media/`. */
export function releasePictures(listed: Readonly<Record<string, unknown>>): CodePictures {
  const digest = (releasePath: string): Digest | null => {
    const value = Object.hasOwn(listed, releasePath) ? listed[releasePath] : undefined;
    return isCodePicture(releasePath) && typeof value === 'string' ? (value as Digest) : null;
  };
  const url = (releasePath: string): string => {
    const known = digest(releasePath);
    if (known === null) throw new Error(`Generator bug: ${releasePath} is not a picture of the compilation code`);
    return `/media/${referenceMediaKey(known, releasePath)}`;
  };
  return { digest, url };
}

/** The regular files under one folder, release-relative; links and hidden names are not walked. */
async function filesUnder(codeRoot: string, folder: string, out: string[]): Promise<void> {
  const entries = await readdir(path.join(codeRoot, folder), { withFileTypes: true }).catch(() => []);
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name.startsWith('.') || out.length >= MAX_PICTURES) continue;
    const relative = `${folder}/${entry.name}`;
    if (entry.isDirectory()) await filesUnder(codeRoot, relative, out);
    else if (entry.isFile()) out.push(relative);
  }
}

async function sha256Of(file: string): Promise<Digest> {
  const hex = createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
  return `sha256:${hex}`;
}

/**
 * The pictures of a working tree's collections, hashed now: `page check` shows them at their release path, as it
 * shows reference images. `names`: the collections of the code.
 */
export async function workingTreePictures(codeRoot: string, names: Iterable<string>): Promise<CodePictures> {
  const digests = new Map<string, Digest>();
  for (const file of await workingTreePictureFiles(codeRoot, names)) {
    digests.set(file, await sha256Of(path.join(codeRoot, file)));
  }
  return { digest: (releasePath) => digests.get(releasePath) ?? null, url: (releasePath) => `/${releasePath}` };
}

/** The release paths of a working tree's code pictures: at most MAX_PICTURES files walked per collection, no links. */
export async function workingTreePictureFiles(codeRoot: string, names: Iterable<string>): Promise<string[]> {
  const pictures: string[] = [];
  for (const name of names) {
    const files: string[] = [];
    await filesUnder(codeRoot, `collections/${name}`, files);
    pictures.push(...files.filter(isCodePicture));
  }
  return pictures;
}
