// The comparisons a person looks at before a release, at two sizes: the release view of the dashboard, what a
// rollback changes, and what a publication of the preview changes (the difference of two releases).
//
// The dashboard and the rollback open the store by the settings of the site, past the store that counts requests. So
// their requests and bytes are not told here; the objects they read are rows of the folder store, and counted there.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { siteRelease } from '../../dist/admin/release.js';
import { changeRows } from '../../dist/core/channels/change-rows.js';
import { changesBetween, readChannelRef, readChannelRelease } from '../../dist/operations/preview-changes.js';
import { roleChanges } from '../../dist/operations/release-diff/addresses.js';
import { outcomesOf } from '../../dist/operations/release-diff/outcomes.js';
import { rollbackChanges } from '../../dist/operations/rollback-changes.js';
import { openStage } from '../../tools/large-site/stage.mjs';
import { cleanupAll } from '../publish/helpers.js';
import {
  LARGE,
  LOCAL_WORK,
  READING_WORK,
  SMALL,
  assertLinear,
  assertNoUploads,
  assertVisitsPerPage,
  shareOf,
} from './counts.js';

const CODE = { chrome: { header: '/en/part-0/text-0' }, hasIcon: false, query: null, access: null };

/** What the readers of a site want of its settings, beside those of the stage. */
const settingsOf = ({ config }) => ({
  ...config,
  missingCredentials: [],
  liveHosts: [],
  liveUrl: null,
  previewUrl: null,
});

function dashboardView(stage) {
  return siteRelease(settingsOf(stage), { signal: new AbortController().signal, timeoutMs: 60_000 });
}

async function releaseNow(store, channel) {
  const { site_release: id } = await readChannelRef(store, channel);
  return readChannelRelease(store, channel, id);
}

/** The rows of `channels.changes` with details, from the records of the two releases. */
async function difference({ store }) {
  const [preview, live] = [await releaseNow(store, 'preview'), await releaseNow(store, 'live')];
  const changes = changesBetween(preview, live);
  const publication = { code: 'pages-only' };
  const codes = { preview: CODE, live: CODE, newCode: null };
  const outcomes = outcomesOf({ live, preview, sent: changes.pages, publication, codes });
  return changeRows({ preview, live }, changes, roleChanges(live, CODE, outcomes));
}

async function reviewsAt(pages) {
  const stage = await openStage({ pages, inFolder: true });
  const share = shareOf(stage.site);
  const ids = share.map(({ id }) => id);
  for (const page of share) await stage.edit(page, 2);
  const { siteRelease: earlier } = await stage.publish([stage.site.pages[1].id, ...ids.slice(0, 1)]);
  await stage.preview(ids);
  const view = await stage.measure(() => dashboardView(stage));
  const rows = await stage.measure(() => difference(stage));
  await stage.publish(ids);
  const rollback = await stage.measure(() => rollbackChanges(stage.config, { to: earlier }));
  return { view, rows, rollback, edited: ids.length };
}

let small;
let large;
before(async () => {
  small = await reviewsAt(SMALL);
  large = await reviewsAt(LARGE);
});
after(cleanupAll);

const changedIn = (pages) => pages.filter(({ state }) => state === 'changed').length;

test('the release view of the dashboard: every page once, and the work grows no faster than the site', () => {
  const { view, edited } = large;
  assert.equal(view.result.pages.length, LARGE);
  assert.equal(changedIn(view.result.pages), edited - 1, 'the edited pages that are not live yet');
  assert.equal(view.result.pages.filter(({ previewed }) => previewed).length, edited);
  assertLinear('release view', small.view.work, view.work, LOCAL_WORK);
  assertVisitsPerPage('release view', small.view.work, view.work, 30);
});

test('the difference of two releases: the changed pages, and the work grows no faster than the site', () => {
  const { rows, edited } = large;
  assert.equal(rows.result.length, edited - 1);
  assertLinear('difference', small.rows.work, rows.work, READING_WORK);
  assertNoUploads('difference', small.rows.work, rows.work);
  assertVisitsPerPage('difference', small.rows.work, rows.work, 239);
});

test('what a rollback changes: the changed pages, and the work grows no faster than the site', () => {
  const { rollback, edited } = large;
  assert.equal(rollback.result.pages.length, edited - 1);
  assertLinear('rollback', small.rollback.work, rollback.work, LOCAL_WORK);
  assertVisitsPerPage('rollback', small.rollback.work, rollback.work, 110);
});
