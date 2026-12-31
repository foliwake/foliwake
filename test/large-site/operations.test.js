// What the operations of a site cost at two sizes, in counts and not in time: list entries visited, rows of the state
// database, JSON parsed and written, requests and bytes of the store, folders listed and files copied. A search
// through all pages for each page fails here on any machine, and so does a new walk through all pages that looks at
// more than a little of each. The site and the counts: tools/large-site.
// By hand at a real size: FOLIWAKE_LARGE_SITE_PAGES=20000 node --test test/large-site/operations.test.js
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { openStage } from '../../tools/large-site/stage.mjs';
import { cleanupAll } from '../publish/helpers.js';
import {
  FOLDER_WORK,
  LARGE,
  READING_WORK,
  SMALL,
  assertLinear,
  assertNoUploads,
  assertVisitsPerPage,
  shareOf,
} from './counts.js';

/**
 * Each operation, in the order they run, with the most list entries it may visit for each page of the site: about one
 * percent over what it visited when this was written. Lower a number when an operation needs less; a higher one is a
 * decision, not a repair. `sameRequests`: the size of the site must not add a store request. `isRead`: it only reads
 * the store, as opening the content (the check of every page's owner) and a recovery with nothing to do.
 */
const OPERATIONS = {
  'preview of every tenth page': { atMost: 4198 },
  'preview of one page': { atMost: 3983, sameRequests: true },
  'preview of the page again': { atMost: 3981, sameRequests: true },
  'publication of the reviewed pages': { atMost: 3961 },
  'publication of one page': { atMost: 3841, sameRequests: true },
  'opening the content': { atMost: 237, sameRequests: true, isRead: true },
  'unpublishing every tenth page': { atMost: 395 },
  'rollback of the site': { atMost: 485, sameRequests: true },
  recovery: { atMost: 237, sameRequests: true, isRead: true },
  'preparing new code': { atMost: 237, sameRequests: true },
  'migration to the new code': { atMost: 4635 },
  'release of the migration': { atMost: 488 },
  'promotion of the earlier code': { atMost: 371, sameRequests: true },
};

/** Runs every operation on a site of `pages` pages; operation → its counts. */
async function workAt(pages) {
  const stage = await openStage({ pages });
  const works = {};
  const measured = async (name, run) => {
    const { result, work } = await stage.measure(run);
    works[name] = work;
    return result;
  };
  await previewsAndPublications(stage, measured);
  await codeReleases(stage, measured);
  return works;
}

async function previewsAndPublications(stage, measured) {
  const share = shareOf(stage.site);
  const ids = share.map(({ id }) => id);
  const one = stage.site.pages[1];
  for (const page of share) await stage.edit(page, 2);
  await measured('preview of every tenth page', () => stage.preview(ids));
  await stage.edit(one, 2);
  await measured('preview of one page', () => stage.preview([one.id]));
  await stage.edit(one, 3);
  const { siteRelease: preview } = await measured('preview of the page again', () => stage.preview([one.id]));
  const reviewed = () => stage.publish(ids, { expect: { preview } });
  const { siteRelease: published } = await measured('publication of the reviewed pages', reviewed);
  await measured('publication of one page', () => stage.publish([one.id]));
  await measured('opening the content', () => stage.openContent());
  await measured('unpublishing every tenth page', () => stage.unpublish(ids));
  await measured('rollback of the site', () => stage.rollback(published));
  await measured('recovery', () => stage.recover());
}

async function codeReleases(stage, measured) {
  const { codeRelease: before } = await stage.prepareCode();
  await stage.changeCode();
  const { codeRelease } = await measured('preparing new code', () => stage.prepareCode());
  const { siteRelease } = await measured('migration to the new code', () => stage.prepareMigration(codeRelease));
  await measured('release of the migration', () => stage.commitMigration(siteRelease));
  await measured('promotion of the earlier code', () => stage.promoteCode(before));
}

let small;
let large;
before(async () => {
  small = await workAt(SMALL);
  large = await workAt(LARGE);
});
after(cleanupAll);

for (const [name, { atMost, sameRequests = false, isRead = false }] of Object.entries(OPERATIONS)) {
  test(`${name}: the work grows no faster than the site`, () => {
    assertLinear(name, small[name], large[name], isRead ? READING_WORK : undefined);
    assertLinear(name, small[name], large[name], FOLDER_WORK);
    if (isRead) assertNoUploads(name, small[name], large[name]);
    assertVisitsPerPage(name, small[name], large[name], atMost);
    if (sameRequests) assert.equal(large[name].requests, small[name].requests, 'the same number of store requests');
  });
}
