// The pages of a working folder, made against the site code beside it: what `page check` reads, and `asset import`.
import { withEntities, workingTreeEntities } from '../collections/local-entities.js';
import type { ArtUses } from '../content/art-uses.js';
import { type SiteResult, buildSite } from '../content/index.js';
import type { PageAssets } from '../content/page-assets.js';
import { localReferences } from '../content/reference-resolve.js';
import { readSiteCode } from '../content/site-code.js';
import type { Site } from '../sites/config.js';
import type { ContentRoot } from './site-content.js';

export interface WorkspacePagesOptions {
  /** The folder that stands in for the site's sources; null: they are read as configured. */
  contentFolder: string | null;
  assets: PageAssets;
  artUses?: ArtUses | undefined;
}

export interface WorkspacePages {
  built: SiteResult;
  siteCode: Awaited<ReturnType<typeof readSiteCode>>;
  /** The folder the files of the diagnostics are named from. */
  filesFrom: string;
}

export async function workspacePages(
  config: Site,
  content: Pick<ContentRoot, 'root' | 'sourceRoots' | 'mapper'>,
  { contentFolder, assets, artUses }: WorkspacePagesOptions,
): Promise<WorkspacePages> {
  const siteCode = await readSiteCode(config.codeRoot);
  const entities = await workingTreeEntities(config, contentFolder);
  // A combined root reports files as `<source-id>/<file>`.
  const filesFrom = content.sourceRoots ? content.root : config.codeRoot;
  const built = await buildSite({
    cwd: filesFrom,
    contentRoot: content.root,
    siteBlocks: { pack: siteCode.pack },
    templates: siteCode.templates,
    authoringDefault: siteCode.authoringDefault,
    externalLinks: siteCode.externalLinks,
    mapper: content.mapper,
    sourceRoots: content.sourceRoots,
    references: withEntities(localReferences(siteCode.references), entities),
    data: config.data,
    assets,
    artUses,
  });
  return { built, siteCode, filesFrom };
}
