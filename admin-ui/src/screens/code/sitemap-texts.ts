// Why a site whose code asks for a sitemap has none, as the dashboard says it.
const NO_SITEMAP: Record<string, string> = {
  'no-address': 'the site has no live address. Set it in Settings, then publish.',
  closed: 'the site code closes it: a rule of access.yaml, or no access.yaml where a Worker delivers the site.',
  'no-pages': 'no page may be listed.',
  off: 'the last rollback went on without it. Publish any page again to build it.',
  'address-changed': 'the live address changed. Publish any page again to build it for the new one.',
};

/** After «No sitemap: »; a reason of a newer server is shown as it is. */
export const noSitemapText = (none: string): string => NO_SITEMAP[none] ?? none;
