// A page as the Pages answers and `channels.changes` give it: its row less what is kept for lookups,
// its title scrubbed of the site's private values, and its review links (as the release view builds them).
import { joinPageUrl } from '../../sites/urls.js';
import type { CoreSite } from '../runtime.js';
import { type Scrub, scrubberFor } from '../scrub.js';
import type { PageRow } from './page-rows.js';
import type { PageAnswer } from './schemas.js';
import type { LinkBases, PagesView } from './view.js';

export function pageAnswer(row: PageRow, scrub: Scrub, bases: LinkBases): PageAnswer {
  const { id, path, folder, status, publishable, edited, dataUpdated, livePath, source, shared } = row;
  const title = row.title === null ? null : scrub(row.title);
  const links = {
    preview: joinPageUrl(bases.preview, row.review.preview),
    live: joinPageUrl(bases.live, row.review.live),
  };
  return { id, path, title, folder, status, publishable, edited, dataUpdated, livePath, source, shared, links };
}

/** The answer of each row of `view` for `site`. */
export function answersOf(view: Pick<PagesView, 'links'>, site: CoreSite): (row: PageRow) => PageAnswer {
  const scrub = scrubberFor(site.privateValues);
  return (row) => pageAnswer(row, scrub, view.links);
}
