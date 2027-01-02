// Entities where no publisher compiles pages (structured-content.md §6.0): `page check` resolves references to the
// collections of the working tree against their tables, as a preview would; a sync, which reads the live code and
// renders nothing anyone sees, knows the live code's collections by name only, so a link to one is not a bad scheme.
// Both only on a site with the setting `collections`; otherwise nothing changes. `foliwake dev` reads them as `page
// check` does (dev-inputs.ts). A content folder given instead of the sources (`--content`) holds the tables too.
import { SHELL_LANG } from '@foliwake/release-formats/constants';

import type { PageReferences } from '../content/reference-resolve.js';
import type { Site } from '../sites/config.js';
import type { Store } from '../store/types.js';
import { readCodeCollections } from './code-configs.js';
import { workingTreePictures } from './code-pictures.js';
import { loadPageEntities, type PageEntities, unresolvedEntities } from './page-entities.js';
import { workingTreeCollectionFiles, workingTreeCollections } from './site-code.js';
import { siteReading } from './reading.js';
import { folderTables } from './table-source.js';

/** The references of a compilation with these entities; unchanged without any. */
export function withEntities<T extends PageReferences>(references: T, entities: PageEntities | null): T {
  return entities === null ? references : { ...references, entities };
}

/**
 * The entities of the working tree's collections; null without the setting, without collections, or refused ones.
 * `contentFolder`: the folder that stands in for the site's sources, whose tables are read from it.
 */
export async function workingTreeEntities(
  site: Site,
  contentFolder: string | null = null,
): Promise<PageEntities | null> {
  if (site.collections !== true) return null;
  try {
    const code = await workingTreeCollections(site.codeRoot, await workingTreeCollectionFiles(site.codeRoot));
    const reading = siteReading(site);
    const pictures = code === null ? null : await workingTreePictures(site.codeRoot, code.collections.keys());
    const tables = contentFolder === null ? reading.tables(null) : folderTables(contentFolder);
    return await loadPageEntities(code, tables, SHELL_LANG, await reading.secrets(), pictures);
  } catch {
    return null; // `collection check` says why the files are refused
  }
}

/** A code's collections by name, for a sync; null when it has none or they cannot be read. */
export async function codeCollectionNames(store: Pick<Store, 'get'>, codeRelease: string) {
  try {
    return unresolvedEntities(await readCodeCollections(store, codeRelease as `cd_${string}`));
  } catch {
    return null;
  }
}
