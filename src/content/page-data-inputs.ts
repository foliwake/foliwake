// What a page's data links make it depend on, for every place that decides whether a page changed: the source
// digest of a release entry and of a sync's snapshot item, `page changes`, and the page cache. A data file, its
// companion record and the companion files it names are inputs (their bytes go into the digests). The page cache
// also depends on the files whose absence matters: a record a data file does not have yet and an MP3's narration
// sidecar (src/content/narration.ts), present or not.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { companionsRecordOf } from '../files/companions.js';
import { narrationSidecarOf } from './narration.js';
import type { PageDataFile } from './page-data.js';

/** PageResult `data`: the data files a page links, by content-root-relative path. */
export type PageData = Readonly<Record<string, PageDataFile>> | undefined;

/** One input of a page's digest: a content-root-relative path and its bytes. */
export interface PageDataInput {
  path: string;
  bytes: Uint8Array;
}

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
 * The bytes of every pageDataPaths file, read below `root`. `rename` gives the name a digest records (a path
 * relative to the page's own source in a combined root); absent: the path as it is.
 */
export async function readPageDataInputs(
  root: string,
  data: PageData,
  rename: (file: string) => string = (file) => file,
): Promise<PageDataInput[]> {
  const inputs: PageDataInput[] = [];
  for (const file of pageDataPaths(data)) {
    inputs.push({ path: rename(file), bytes: await readFile(path.join(root, ...file.split('/'))) });
  }
  return inputs;
}
