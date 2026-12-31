// The two sizes the counting tests compare, and their rules: work may grow with the site, never faster than the site,
// and not by more than it grew when a rule was written.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';

import { entryOf } from '../../tools/large-site/releases.mjs';
import { largeSite } from '../../tools/large-site/site.mjs';

/** How many times larger the large site is. */
const TIMES = 3;

/** Pages of the large site; the variable is for a run by hand at a real size. */
export const LARGE = Number(process.env.FOLIWAKE_LARGE_SITE_PAGES ?? 360);
export const SMALL = Math.floor(LARGE / TIMES);

/** What a process does by itself. */
export const LOCAL_WORK = ['visited', 'rows', 'parsed', 'serialized'];

/** What it asks of the store it was given. A reader that opens the store by its settings does not show here. */
const STORE_WORK = ['requests', 'bytesUp', 'bytesDown'];

/** What an operation that opens the content lists and copies. */
export const FOLDER_WORK = ['listings', 'listed', 'placed'];

/** The counts of work that reads the store and must send it nothing: see assertNoUploads. */
export const READING_WORK = [...LOCAL_WORK, 'requests', 'bytesDown'];

/** The numbers in IDs and counts have more digits on a larger site. */
const LONGER_NUMBERS = 1.03;

/** Fails when one of the counts named grew faster than the number of pages, or counted nothing. */
export function assertLinear(what, small, large, counted = [...LOCAL_WORK, ...STORE_WORK]) {
  for (const name of counted) {
    const told = `${what}, ${name}: ${small[name]} at ${SMALL} pages, ${large[name]} at ${LARGE}`;
    assert.ok(small[name] > 0, `${told}: nothing was counted`);
    assert.ok(large[name] <= small[name] * TIMES * LONGER_NUMBERS, `${told}: grew faster than the site`);
  }
}

/** Fails when work that only reads sent the store anything, at either size. */
export function assertNoUploads(what, small, large) {
  assert.equal(small.bytesUp, 0, `${what}: bytes sent to the store at ${SMALL} pages`);
  assert.equal(large.bytesUp, 0, `${what}: bytes sent to the store at ${LARGE} pages`);
}

/** Fails when each page of the site costs more visits of list entries than `atMost`: a new walk through all pages. */
export function assertVisitsPerPage(what, small, large, atMost) {
  const visits = (large.visited - small.visited) / (LARGE - SMALL);
  assert.ok(visits <= atMost, `${what}: ${visits.toFixed(1)} list entries visited per page, at most ${atMost}`);
}

/** Every tenth page: a share of the site that grows with it. */
export const shareOf = ({ pages }) => pages.filter((page, n) => n % 10 === 0);

/** A release of `pages` generated pages, as an object. */
export function releaseOf(pages) {
  const site = largeSite({ pages });
  const entries = Object.fromEntries(site.pages.map((page) => [page.path, entryOf(site, page).entry]));
  return { schema: 'content-release/1', html_contract: 2, entries };
}
