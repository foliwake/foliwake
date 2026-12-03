// History host names (design note §2): one host per (site, release),
// `r-<32 hex of the site release>--<site>.<historyDomain>`. The label uses the
// `<name>--<site>` rule of site branch hosts (src/branches/names.ts), so it is
// at most 2 + 32 + 2 + 12 = 48 characters (one DNS label ≤ 63). Release IDs
// are never truncated; a site whose ID the rule refuses has no history host.
import { siteBranchHostSiteProblem } from '@foliwake/release-formats/branches';

export const DEFAULT_HISTORY_DOMAIN = 'history.localhost';
export const DEFAULT_HISTORY_PORT = 8097;

const LABEL = /^r-([0-9a-f]{32})--([a-z0-9-]{1,12})$/;
const DOMAIN = /^(?=.{1,200}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Why `siteId` cannot have history hosts, or null. */
export function historySiteProblem(siteId: string): string | null {
  const problem = siteBranchHostSiteProblem(siteId);
  return problem ? problem.replace(/branch hosts <branch>--<site>/g, 'history hosts r-<release>--<site>') : null;
}

export function historyDomainProblem(domain: unknown): string | null {
  return typeof domain === 'string' && DOMAIN.test(domain) ? null : `invalid history domain ${JSON.stringify(domain)} (lowercase host name without port)`;
}

/** The host name of a release's history (no port), or null when the site cannot have one. */
export function historyHostName(siteId: string, release: string, domain: string): string | null {
  const match = /^sr_([0-9a-f]{32})$/.exec(release);
  if (!match || historySiteProblem(siteId)) return null;
  return `r-${match[1]}--${siteId}.${domain}`;
}

/** A normalized host (lowercase, no port, no trailing dot) → its (site, release), or null when it is not a history host of `domain`. */
export function parseHistoryHost(host: string, domain: string): { site: string; release: string } | null {
  if (!host.endsWith(`.${domain}`)) return null;
  const label = host.slice(0, -(domain.length + 1));
  const match = LABEL.exec(label);
  if (!match) return null;
  const site = match[2];
  if (historySiteProblem(site)) return null;
  return { site, release: `sr_${match[1]}` };
}
