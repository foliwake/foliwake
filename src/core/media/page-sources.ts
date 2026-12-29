// Whether the source of a page still has it, told from what each source brought last (its selected snapshot). Local reads
// only. A working folder is read by the preview itself, so a page that may be in one is not told.
import { type SourceSite, isWorkingFolder, readManifest, readSelection } from '../../sources/snapshots.js';
import type { SourceState } from './uses-schemas.js';

export type SourceOf = (page: string) => SourceState;

type Sources = Pick<SourceSite, 'stateDir' | 'sources'>;

/** The pages a source brought last; null when they cannot be told. */
async function pagesOf(site: Sources, source: SourceSite['sources'][number]): Promise<string[] | null> {
  if (isWorkingFolder(source)) return null;
  try {
    const selection = await readSelection(site, source.id);
    if (selection === null) return null;
    return (await readManifest(site, source.id, selection.snapshot)).items.map((item) => item.page_id);
  } catch {
    return null;
  }
}

export async function pagesInSources(site: Sources): Promise<SourceOf> {
  const brought = await Promise.all(site.sources.map((source) => pagesOf(site, source)));
  const there = new Set(brought.flatMap((pages) => pages ?? []));
  const isWhole = brought.every((pages) => pages !== null);
  return (page) => {
    if (there.has(page)) return 'has';
    return isWhole ? 'gone' : 'unknown';
  };
}
