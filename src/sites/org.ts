// Organisations as site settings see them: the default one, and the host label of a site's
// organisation in `<site>--<org>` hosts.
import { orgHostLabelProblem } from '@foliwake/release-formats/branches';

/** The organisation of a site that names none (src/core/grants.ts uses it too). */
export const DEFAULT_ORG = 'default';

/**
 * The `<org>` of the site's hosts: its organisation id, or the default one. Null when the id
 * cannot be one DNS label part (more than 12 characters); the site then keeps the hosts without org.
 */
export function orgHostLabelOf(site: { org?: string | undefined }): string | null {
  const org = site.org ?? DEFAULT_ORG;
  return orgHostLabelProblem(org) === null ? org : null;
}
