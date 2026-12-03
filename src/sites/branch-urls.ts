// The addresses of a branch preview, from a site's settings.
import { isValidLabel } from '@foliwake/release-formats/branches';
import { siteBranchUrlOf } from './addresses.js';
import type { Site } from './config.js';

type BranchHostSettings = Pick<Site, 'id' | 'previewUrl' | 'previewBaseHost' | 'previewPort' | 'branchHostDomain'> & { addresses?: Pick<Site['addresses'], 'branchOrgLabel'> };

// A branch's code is shown only on its labelled host — the default branch
// included. The plain preview host is the author review view (preview content
// pinned with the code of the preview site release).
// `name` is a label or a readable host name (frontend-branch-previews.md).
// A site whose previewUrl is its preview base host itself (the hosted gateway)
// gets that URL's scheme and port; otherwise the listener's.
export function branchPreviewUrl(config: BranchHostSettings, name: string | null | undefined): string {
  if (config.previewUrl) {
    try {
      const url = new URL(config.previewUrl);
      if (url.hostname === config.previewBaseHost) return `${url.protocol}//${name}.${url.host}/`;
    } catch {
      // previewUrl is validated at load; fall through to the listener URL.
    }
  }
  return `http://${name}.${config.previewBaseHost}:${config.previewPort}/`;
}

// `https://<name>--<site>--<org>.<branchHostDomain>/` (hosted frontend branch
// previews; src/branches/names.ts): the readable name when the branch owns a
// usable one, otherwise the hash-suffixed fallback. Scheme and port from the
// site's previewUrl when it has one, otherwise the preview listener's.
export function siteBranchUrl(config: BranchHostSettings, label: string | null | undefined, host: string | null | undefined): string | null {
  if (!config.branchHostDomain || !label || !isValidLabel(label)) return null;
  // The one builder shared with the dashboard (src/sites/addresses.ts).
  return siteBranchUrlOf({ branchHostDomain: config.branchHostDomain, previewUrl: config.previewUrl ?? null, branchOrgLabel: config.addresses?.branchOrgLabel ?? null }, config.id, label, host, { scheme: 'http', port: config.previewPort });
}

/** The URLs of a branch for people: its site branch host first, then its readable host, then its label host. */
export function describeBranchUrls({ site, readable, label }: { site: string | null; readable: string | null; label: string }): string {
  const urls = readable ? `${readable} (also ${label})` : label;
  return site ? `${site} (also ${urls})` : urls;
}
