// What the dashboard says of the sitemap: why a site that asks for one has none, and what a rollback would put into it.
import type { RollbackChanges } from '../../api/core';

const NO_SITEMAP: Record<string, string> = {
  'no-address': 'the site has no live address. Set it in Settings, then publish.',
  closed: 'the access rules of the site code close it.',
  'no-pages': 'no page may be listed.',
  off: 'a rollback from damaged code turned it off. The next publication builds it again.',
  'address-changed': 'the live address changed. Publish any page again to build it for the new one.',
};

/** After «No sitemap: »; a reason of a newer server is shown as it is. */
export const noSitemapText = (none: string): string => NO_SITEMAP[none] ?? none;

export interface SitemapQuestionText {
  lead: string;
  paths: string[];
  /** «and 5 more.»; null: all are listed. */
  rest: string | null;
}

/** What the yes of a rollback also agrees to; null: nothing about the sitemap. */
export function sitemapQuestionText({ sitemap }: Pick<RollbackChanges, 'sitemap'>): SitemapQuestionText | null {
  if (sitemap?.isOff) {
    const lead =
      'The code that is live is damaged, so this version goes live without a sitemap. The next publication builds it ' +
      'again.';
    return { lead, paths: [], rest: null };
  }
  if (!sitemap?.wider) return null;
  const { count, examples } = sitemap.wider;
  const [pages, them] = count === 1 ? ['1 page', 'it'] : [`${count} pages`, 'them'];
  const lead = `The sitemap will name ${pages} that it does not name now, so search engines will be told of ${them}:`;
  const rest = count > examples.length ? `and ${count - examples.length} more.` : null;
  return { lead, paths: examples, rest };
}
