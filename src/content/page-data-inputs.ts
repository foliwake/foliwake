// What a page's data links make it depend on, for every place that decides whether a page changed: the source
// digest of a release entry and of a sync's snapshot item, `page changes`, and the page cache. A data file, its
// companion record and the companion files it names are inputs (their bytes go into the digests). The page cache
// also depends on the files whose absence matters: a record a data file does not have yet and an MP3's narration
// sidecar (src/content/narration.ts), present or not.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { companionsRecordOf } from '../files/companions.js';
import { digestBytes } from '../shared/canonical.js';
import type { PageInputDigest } from '../shared/page-inputs.js';
import { narrationSidecarOf } from './narration.js';
import type { PageDataFile } from './page-data.js';

/** PageResult `data`: the data files a page links, by content-root-relative path. */
export type PageData = Readonly<Record<string, PageDataFile>> | undefined;

/** The files whose bytes a page's data links depend on: each data file, its record, its companions. Sorted. */
export function pageDataPaths(data: PageData): string[] {
  const paths = new Set<string>();
  for (const [source, file] of Object.entries(data ?? {})) {
    paths.add(source);
    if (file.record !== undefined) paths.add(file.record);
    for (const companion of file.companions) paths.add(companion.name);
  }
  return [...paths].sort();
}

/** pageDataPaths, plus the files whose absence the page's result depends on (a missing record, a sidecar). */
export function pageDataDependencies(data: PageData): string[] {
  const paths = new Set(pageDataPaths(data));
  for (const [source, file] of Object.entries(data ?? {})) {
    paths.add(companionsRecordOf(source));
    if (file.kind === 'audio') paths.add(narrationSidecarOf(source));
  }
  return [...paths].sort();
}

/**
 * The digest of every pageDataPaths file, read below `root` one at a time (only digests are kept, so many large
 * companions never sit in memory together). `rename` gives the name a digest records (a path relative to the
 * page's own source in a combined root); absent: the path as it is.
 */
export async function readPageDataInputs(
  root: string,
  data: PageData,
  rename: (file: string) => string = (file) => file,
): Promise<PageInputDigest[]> {
  const inputs: PageInputDigest[] = [];
  for (const file of pageDataPaths(data)) {
    const digest = digestBytes(await readFile(path.join(root, ...file.split('/'))));
    inputs.push({ path: rename(file), digest });
  }
  return inputs;
}
