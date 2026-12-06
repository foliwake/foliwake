// `sites.delete`: an admin of the site's organisation (or the
// installation) removes the site from the server. Conservative by design:
//  - only a server that keeps its sites in its database; the id typed again as `confirm`;
//  - refused while any operation of the site is unfinished, and while its live release has pages unless
//    `force` (the pages stop being served here);
//  - refused while a membership narrowed to the site, an open invitation or a CI key names it: a new site
//    with the same id would inherit that access (change or revoke them first);
//  - the entry and its revisions are removed and the removal audited in one transaction;
//  - the state folder and the code checkout are set aside under a new name, not deleted, and only when no
//    remaining site uses them; the bucket is never touched (the operator empties it).
import path from 'node:path';

import { livePageCount, setFoldersAside } from '../../operations/site-deletion.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import type { SiteReferences } from '../../sites/store/types.js';
import { refusal } from '../errors.js';
import { requireGrant, requireSiteAccess } from '../grants.js';
import { openOperationTable } from '../operations/table.js';
import type { CoreRuntime, SiteEntries } from '../runtime.js';
import type { CoreContext } from '../trpc.js';
import type { SiteDeleteInput, SiteDeleteResult } from './delete-schema.js';
import { credentialedSite } from './settings.js';
import { refuseWhileMoving } from './storage/moving.js';

type Removable = SiteEntries & Required<Pick<SiteEntries, 'remove'>>;

async function removableEntries(runtime: CoreRuntime): Promise<Removable> {
  const entries = runtime.siteEntries;
  if (!entries?.remove || !(await entries.available())) {
    throw refusal(
      'SITES_IN_FILE',
      'refused',
      'The sites of this configuration are listed in its file (a local project); edit the file.',
    );
  }
  return entries as Removable;
}

const busy = () =>
  refusal(
    'SITE_DELETE_BUSY',
    'busy',
    'Operations of this site are queued or running; wait for them (`operation list`), then delete again. ' +
      'Nothing was changed.',
  );

async function refuseUnfinished(dbPath: string, siteId: string): Promise<void> {
  const table = await openOperationTable(dbPath);
  try {
    if (table.unfinished(siteId).length > 0) throw busy();
  } finally {
    table.close();
  }
}

function referencedRefusal({ memberships, invitations, ciKeys }: SiteReferences) {
  const named = [
    `${memberships} membership(s) narrowed to it`,
    `${invitations} open invitation(s)`,
    `${ciKeys} CI key(s)`,
  ];
  const message =
    `Still named by ${named.join(', ')}: a new site with this id would inherit that access. ` +
    'Change or revoke them first (`org members`, `account keys`); nothing was changed.';
  return refusal('SITE_REFERENCED', 'refused', message);
}

/** The folders of the remaining sites: never set aside. */
async function foldersInUse(runtime: CoreRuntime, deleted: string): Promise<Set<string>> {
  const used = new Set<string>();
  for (const site of await runtime.sites()) {
    if (site.id === deleted) continue;
    const settings = await runtime.siteSettings(site.id);
    used.add(path.resolve(settings.stateDir)).add(path.resolve(settings.codeRoot));
  }
  return used;
}

export async function deleteSite(ctx: CoreContext, input: SiteDeleteInput): Promise<SiteDeleteResult> {
  const site = await requireSiteAccess(ctx, input.site, 'site.admin');
  const entries = await removableEntries(ctx.runtime);
  if (input.confirm !== site.id)
    throw refusal(
      'DELETE_CONFIRMATION_MISMATCH',
      'invalid',
      "The confirmation is not this site's id; nothing was changed. Type the site id exactly to delete the site.",
    );
  const stored = await entries.get(site.id);
  if (!stored) throw refusal('SITE_UNKNOWN', 'not_found', 'There is no such site.');
  const settings = await credentialedSite(ctx.runtime, site.id);
  const folders = [path.resolve(settings.stateDir), path.resolve(settings.codeRoot)];
  const principal = requireGrant(ctx.grant).principal;
  const removed = await withFileLock(
    path.join(settings.stateDir, 'creation.lock'),
    async () => {
      await refuseUnfinished(settings.dbPath, site.id);
      await refuseWhileMoving(settings.dbPath, site.id);
      const livePages = await livePageCount(settings);
      if (livePages > 0 && !input.force)
        throw refusal(
          'SITE_HAS_LIVE_PAGES',
          'refused',
          `The live site has ${livePages} page(s); unpublish them first, or delete with force ` +
            '(they stop being served here). Nothing was changed.',
        );
      const result = await entries.remove(site.id, {
        expectRevision: stored.revision,
        actor: principal,
        details: { livePages, force: input.force === true },
      });
      if (!result.ok && result.reason === 'referenced') throw referencedRefusal(result.references);
      if (!result.ok)
        throw refusal(
          'SITE_CONFLICT',
          'conflict',
          'The site changed while it was being deleted; read it again and repeat. Nothing was changed.',
        );
      return { org: result.org, livePages };
    },
    { waitMs: 0 },
  ).catch((error: unknown) => {
    throw error instanceof FileLockBusy ? busy() : error;
  });
  const moved = await setFoldersAside(folders, await foldersInUse(ctx.runtime, site.id), new Date());
  return {
    site: site.id,
    org: removed.org,
    livePages: removed.livePages,
    foldersSetAside: moved.length,
    bucket: 'kept',
  };
}
