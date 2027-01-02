// What the pages of the working files are compiled with: the site code beside them, and the tables of its collections.
// `content.validate` and the check of `asset:` references (src/cli/asset-references.ts) build with the same.
import { withEntities, workingTreeEntities } from '../../collections/local-entities.js';
import { localReferences } from '../../content/reference-resolve.js';
import { readSiteCode } from '../../content/site-code.js';
import type { Site } from '../../sites/config.js';

/** `contentFolder`: the folder that stands in for the site's sources; null: none does. */
export async function workingCode(site: Site, contentFolder: string | null) {
  const siteCode = await readSiteCode(site.codeRoot);
  const entities = await workingTreeEntities(site, contentFolder);
  const compile = {
    siteBlocks: { pack: siteCode.pack },
    templates: siteCode.templates,
    authoringDefault: siteCode.authoringDefault,
    pageImage: siteCode.pageImage,
    readers: siteCode.settings.readers,
    externalLinks: siteCode.externalLinks,
    references: withEntities(localReferences(siteCode.references), entities),
    data: site.data,
  };
  return { siteCode, compile };
}
