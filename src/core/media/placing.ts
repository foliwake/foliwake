// What a new item at a path would meet: the one rule of exact duplicates (docs/contracts/media-catalog.md §11), asked
// by `media.create` at the state its entry would follow, and by `media.createPlan` before a byte is sent.
import type { z } from 'zod';

import type { CatalogItem, CatalogState, VersionFacts } from '../../catalog/index.js';
import { declareOriginal } from '../../files/upload/originals.js';
import { CoreFailure } from '../errors.js';
import type { Media } from './access.js';
import { duplicateOf, occupantOf, showsFile } from './lookup.js';
import type { CreatePlan, PlannedFile, createPlanInput } from './schemas.js';
import { requireTaken, versionOfFile } from './stored-file.js';

/**
 * `unchanged`: the item at the path shows this very file. `taken`: it shows another one. `trashed`: it is in the trash,
 * and keeps its path; that it may show this file changes nothing. `duplicate`: the path is free and another item shows
 * the file; `item` is null when the caller may read none of those.
 */
export type Placing =
  | { outcome: 'new'; item: null }
  | { outcome: 'unchanged' | 'taken' | 'trashed'; item: CatalogItem }
  | { outcome: 'duplicate'; item: CatalogItem | null };

/** Refused as occupantOf refuses: the caller may not put an item there, or may not read the one in the way. */
export function placingOf(media: Media, state: CatalogState, path: string, version: VersionFacts): Placing {
  const there = occupantOf(media, state, path);
  if (there?.state === 'trashed') return { outcome: 'trashed', item: there };
  if (there !== null) return { outcome: showsFile(there, version) ? 'unchanged' : 'taken', item: there };
  const same = duplicateOf(media, state, version);
  return same === null ? { outcome: 'new', item: null } : { outcome: 'duplicate', item: same.item };
}

type PlanInput = z.output<typeof createPlanInput>;

function planned(media: Media, state: CatalogState, { path, file }: PlanInput['files'][number]): PlannedFile {
  try {
    requireTaken(declareOriginal(media.config.data ?? null, file));
    const { outcome, item } = placingOf(media, state, path, versionOfFile(file));
    return { outcome, item: item && { id: item.id, path: item.path }, problem: null };
  } catch (error) {
    if (!(error instanceof CoreFailure)) throw error;
    const { code, message } = error.coreError;
    return { outcome: 'refused', item: null, problem: { code, message } };
  }
}

/** What `media.create` would meet for each file, in the order asked, all at one state. Writes nothing. */
export async function planCreate(media: Media, { files }: PlanInput): Promise<CreatePlan> {
  const { state } = await media.catalog.read();
  return { files: files.map((file) => planned(media, state, file)) };
}
