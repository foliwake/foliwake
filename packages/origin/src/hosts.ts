// Preview-host routing rules of the origin (pure functions, no I/O), shared by
// the origin's request routing (src/origin/server.ts) and by the validation of
// a configured author preview address (`previewUrl`, src/sites/urls.ts and
// src/sites/config.ts), so both use exactly the same rule.
//
// - Single-site preview listener: `<label>.localhost` selects that branch
//   (branchHostOf); any other host is the plain preview host.
// - Multi-site preview listener: `<previewBaseHost>` is that site's plain
//   preview host; `<one DNS label>.<previewBaseHost>` selects that site's
//   branch (classifyPreviewHost); deeper names are unknown hosts.
// - The one label is a branch label (`<slug>--<8 hex>`) or a readable host
//   name (`<slug>`, resolved by the origin through its branch-hosts record;
//   website/guide/branch-previews.md). Both are branch hosts here.
//
// The plain preview host is the author review view: the preview content with
// the code of its preview site release (never branch-selected code). A branch
// host renders branch-selected code, so an author preview address must never
// be one.
import { type BranchLabel, isValidLabel, parseSiteBranchHostLabel } from '@foliwake/release-formats/branches';

/**
 * The branch a preview request is for: `{ explicit: false }` is the plain
 * preview host; an explicit host carries its raw label and, when valid, the label.
 */
export type BranchHost = { explicit: false } | { explicit: true; raw: string; label: BranchLabel | null };

export const BRANCH_HOST_SUFFIX = '.localhost';

// Host header → { explicit, label, raw } on the single-site preview listener.
// Only `<label>.localhost` selects a branch explicitly; the label is matched
// exactly, never decoded or normalised beyond DNS case-folding.
export function branchHostOf(hostHeader: unknown): BranchHost {
  if (typeof hostHeader !== 'string' || hostHeader === '') return { explicit: false };
  let hostname = hostHeader.trim().toLowerCase();
  if (hostname.startsWith('[')) return { explicit: false }; // IPv6 literal, e.g. [::1]:8081
  hostname = hostname.replace(/:\d*$/, '');
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1);
  if (!hostname.endsWith(BRANCH_HOST_SUFFIX)) return { explicit: false };
  const raw = hostname.slice(0, -BRANCH_HOST_SUFFIX.length);
  return { explicit: true, raw, label: isValidLabel(raw) ? raw : null };
}

/**
 * Multi-site preview routing of a normalized host (lowercase, no port, no
 * trailing dot) among the configured preview base hosts: the matching base
 * and the branch host it selects (`{ explicit: false }` for the base itself),
 * or null for a host no site serves.
 */
export function classifyPreviewHost(
  host: string,
  bases: readonly string[],
): { base: string; branchHost: BranchHost } | null {
  for (const base of bases) {
    if (host === base) return { base, branchHost: { explicit: false } };
    if (host.endsWith(`.${base}`)) {
      const raw = host.slice(0, -(base.length + 1));
      if (raw.includes('.')) return null;
      return { base, branchHost: { explicit: true, raw, label: isValidLabel(raw) ? raw : null } };
    }
  }
  return null;
}

/**
 * Why `host` (the host of a configured author preview address) is not
 * allowed, or null. Refused: a host the multi-site preview listener routes to
 * a branch (`<label>.<previewBaseHost>` of any site — branch-selected code),
 * the plain preview host of another site, and a host the single-site preview
 * listener routes to a branch (`<label>.localhost`) unless it is a configured
 * preview base host. Any other host (a public alias, a CDN) is accepted: what
 * it forwards to cannot be verified here — it must forward to the plain
 * preview host `ownBase`.
 */
export function authorPreviewHostProblem(
  host: string,
  { ownBase, bases }: { ownBase: string; bases: readonly string[] },
): string | null {
  const name = host.toLowerCase().replace(/\.$/, '');
  const all = bases.includes(ownBase) ? bases : [ownBase, ...bases];
  const routed = classifyPreviewHost(name, all);
  if (routed?.branchHost.explicit) {
    return `${name} is a branch preview host (under ${routed.base}): it renders the code a branch selects, not the code a publication puts live. Use the plain preview host ${ownBase}, or a public address that forwards to it.`;
  }
  if (routed && routed.base !== ownBase) {
    return `${name} is the preview host of another site. Use this site's preview host ${ownBase}, or a public address that forwards to it.`;
  }
  if (!routed && branchHostOf(name).explicit) {
    return `${name} is a branch preview host (<label>${BRANCH_HOST_SUFFIX}): it renders the code a branch selects, not the code a publication puts live. Use the plain preview host ${ownBase}, or a public address that forwards to it.`;
  }
  return null;
}

/**
 * Hosted branch previews `<name>--<site>.<domain>` (src/branches/names.ts,
 * "site branch hosts"): the site id and branch host a normalized host names
 * under one of the configured branch host domains, or null. Only one DNS
 * label under the domain is routed: `<name>--<site>` or `<name>--<site>--<org>`;
 * a label without "--" (an explicit host such as `demo`), deeper names,
 * invalid names, site ids and org labels are not branch hosts.
 * Whether `site` is configured with this domain is the caller's decision.
 */
export function classifyBranchDomainHost(
  host: string,
  domains: readonly string[],
): { domain: string; site: string; org: string | null; branchHost: Extract<BranchHost, { explicit: true }> } | null {
  for (const domain of domains) {
    if (!host.endsWith(`.${domain}`)) continue;
    const raw = host.slice(0, -(domain.length + 1));
    if (raw.includes('.')) continue;
    const parsed = parseSiteBranchHostLabel(raw);
    if (!parsed) continue;
    const branchHost = { explicit: true as const, raw: parsed.name, label: parsed.label };
    return { domain, site: parsed.site, org: parsed.org, branchHost };
  }
  return null;
}
