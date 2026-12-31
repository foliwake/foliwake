// The two sizes the counting tests compare, and their rules: work may grow with the site, never faster than the site,
// and not by more than it grew when a rule was written.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';

/** How many times larger the large site is. */
const TIMES = 3;

/** Pages of the large site; the variable is for a run by hand at a real size. */
export const LARGE = Number(process.env.FOLIWAKE_LARGE_SITE_PAGES ?? 360);
export const SMALL = Math.floor(LARGE / TIMES);

/** What may grow only as the site does. */
const COUNTED = ['visited', 'rows', 'parsed', 'serialized', 'requests', 'bytesUp', 'bytesDown'];

/** The numbers in IDs and counts have more digits on a larger site. */
const LONGER_NUMBERS = 1.03;

/** Fails when one of the counts grew faster than the number of pages. */
export function assertLinear(what, small, large) {
  for (const name of COUNTED) {
    const told = `${what}, ${name}: ${small[name]} at ${SMALL} pages, ${large[name]} at ${LARGE}`;
    assert.ok(large[name] <= small[name] * TIMES * LONGER_NUMBERS, told);
  }
}

/** Fails when each page of the site costs more visits of list entries than `atMost`: a new walk through all pages. */
export function assertVisitsPerPage(what, small, large, atMost) {
  const visits = (large.visited - small.visited) / (LARGE - SMALL);
  assert.ok(visits <= atMost, `${what}: ${visits.toFixed(1)} list entries visited per page, at most ${atMost}`);
}

/** Every tenth page: a share of the site that grows with it. */
export const shareOf = ({ pages }) => pages.filter((page, n) => n % 10 === 0);
