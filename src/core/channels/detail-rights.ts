// What a caller of `channels.changes` with `detail` may be told beside what `read` allows. The answer gathers facts
// that have endpoints of their own, and tells each only to who may ask there: items of Media as `media.uses` does
// (`media.read`), files of the source as the files API does (`files.read`). The losses are told to every reader.
import { refusal } from '../errors.js';
import { type Grant, membershipFor, requireGrant } from '../grants.js';
import { type Action, roleAllows } from '../permissions.js';
import type { CoreSite } from '../runtime.js';
import type { CoreContext } from '../trpc.js';

export interface DetailRights {
  items: boolean;
  files: boolean;
}

export function mayDo(grant: Grant, site: CoreSite, action: Action): boolean {
  if (grant.installation) return true;
  const membership = membershipFor(grant, site);
  return membership !== null && roleAllows(membership.role, membership.live, action);
}

/** Refused for a sign-in key whose class may not read the site's status and pages, whatever its account may. */
export function requireDetailKey({ keyMayCall = () => true }: CoreContext): void {
  if (keyMayCall('sites.status') && keyMayCall('pages.list')) return;
  throw refusal('KEY_FORBIDS', 'forbidden', 'This sign-in key may not ask for the detail of changes.');
}

export function detailRights({ grant: asked }: CoreContext, site: CoreSite): DetailRights {
  const grant = requireGrant(asked);
  return { items: mayDo(grant, site, 'media.read'), files: mayDo(grant, site, 'files.read') };
}
