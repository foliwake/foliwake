// The source digest of a page of a folder: what a publication of it records as `source_digest`
// (src/shared/page-inputs.ts), so that a page on disk can be compared with one of a release.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Digest } from '../shared/canonical.js';
import { pageInputDigest } from '../shared/page-inputs.js';
import { readPageDataInputs } from './page-data-inputs.js';
import type { PageResult } from './page.js';

/** `rename`: the name a file of the content root has in the digest (a combined root names it below its source). */
export async function pageFolderDigest(
  contentRoot: string,
  page: Pick<PageResult, 'source' | 'images' | 'mapped' | 'data' | 'assets'>,
  rename: (file: string) => string = (file) => file,
): Promise<Digest> {
  const markdownBytes = await readFile(path.join(contentRoot, page.source));
  const images: Array<{ path: string; bytes: Buffer }> = [];
  for (const image of page.images) {
    images.push({ path: rename(image), bytes: await readFile(path.join(contentRoot, image)) });
  }
  const data = await readPageDataInputs(contentRoot, page.data, rename);
  return pageInputDigest({ markdownBytes, images, mapped: page.mapped, data, assets: page.assets?.items });
}
