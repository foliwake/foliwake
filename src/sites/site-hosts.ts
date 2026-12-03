// The site's own hosts, as a source plugin receives them (ReadPageRequest `siteHosts`): a link an author wrote to
// one of them is a link to the site itself, which a plugin may keep as a root path (`/lessons/x`) so it works on
// every host the page is served from (live, aliases, preview).
import type { Site } from './config-types.js';

type Hosts = Pick<Site, 'liveHosts' | 'previewBaseHost' | 'liveUrl' | 'previewUrl'>;

/** The live hosts, the preview base host and the hosts of the public addresses: lower case, no port, no repeats. */
export function siteHostsOf(site: Hosts): string[] {
  const hosts = [...site.liveHosts, site.previewBaseHost, hostOf(site.liveUrl), hostOf(site.previewUrl)];
  const clean = hosts.filter((host): host is string => typeof host === 'string' && host !== '');
  return [...new Set(clean.map((host) => host.toLowerCase().replace(/:\d+$/, '')))];
}

function hostOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}
