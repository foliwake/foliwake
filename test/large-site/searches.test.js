// The lookups of an operation that has every page of a site for its subject, each by itself: beside the reading of
// the pages, a search among the selected ones would not show in the counts of a whole operation.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { syncChanges } from '../../dist/admin/preview-changes.js';
import { comparePrepared } from '../../dist/publish/expected-version.js';
import { classifySelected } from '../../dist/publish/content-target.js';
import { migrationPageSet } from '../../dist/publish/migration-rules.js';
import { changedPages, liveChangesNotInPreview } from '../../dist/publish/pending-code.js';
import { preparedByOf } from '../../dist/publish/preview-compose.js';
import { inheritedMarkdown } from '../../dist/publish/preview-entries.js';
import { previewKeep } from '../../dist/publish/preview-keep.js';
import { entryDigest } from '../../dist/publish/records.js';
import { workCounter } from '../../tools/large-site/work.mjs';
import { LARGE, SMALL, assertLinear, releaseOf } from './counts.js';

const { measure } = workCounter({});
const CONTRACT = 2;
const DIGEST = `sha256:${'e'.repeat(64)}`;

/** The release with another text on every page. */
function edited({ entries, ...release }) {
  const change = ([path, entry]) => [path, { ...entry, body: DIGEST, source_digest: DIGEST }];
  return { ...release, entries: Object.fromEntries(Object.entries(entries).map(change)) };
}

const rowsOf = ({ entries }) =>
  Object.entries(entries).map(([path, entry]) => ({ page_id: entry.page_id, path, entry }));

/** Every page selected, edited, and kept or prepared before: what each lookup below works on. */
function siteOf(pages) {
  const live = releaseOf(pages);
  const next = edited(live);
  const rows = rowsOf(next);
  const selected = rows.map(({ page_id, path, entry }) => ({
    page_id,
    base_entry: entryDigest(live.entries[path], CONTRACT),
    base_path: path,
    snapshot_entry: entryDigest(entry, CONTRACT),
  }));
  return { live, next, rows, selected, ids: rows.map(({ page_id }) => page_id) };
}

const liveState = (cr) => ({ cr, srId: 'sr_live', sr: { code_release: 'cd_a' } });

/** A preview that keeps an edit of every page, each prepared by the operation before the last one. */
function keepEveryEdit({ live, next, ids }) {
  const records = {
    'site-release': { content_release: 'cr_base', code_release: 'cd_a', live_site_release: 'sr_live' },
  };
  const core = { readRecord: async (kind) => records[kind] ?? next };
  const retained = ids.map((page_id) => ({ page_id, prepared_by: { operation: 'op_a', site_release: 'sr_a' } }));
  const steps = {
    walkChain: () => assert.fail('the preview is the pinned one'),
    previewIntentOf: () => ({ operation_id: 'op_b', pages: [], retained }),
    assertCodeDeclares: async () => {},
  };
  const intent = { operation_id: 'op_c', snapshot: [], preview_selected: [], source_pages: ids };
  const options = { selectedIds: new Set(), recheck: true };
  return previewKeep(core, steps).keepFromBase(intent, liveState(live), 'sr_base', options);
}

/** A preview update of every page that finds a newer preview: each page is checked again before it is replaced. */
function recheckEveryPage({ next, rows, selected, ids }) {
  const records = {
    'site-release': { content_release: 'cr_base', code_release: 'cd_a', live_site_release: 'sr_live' },
  };
  const steps = {
    walkChain: () => assert.fail('no preview is pinned'),
    previewIntentOf: () => null,
    assertCodeDeclares: async () => {},
  };
  const core = { readRecord: async (kind) => records[kind] ?? next };
  const intent = { operation_id: 'op_c', snapshot: rows, preview_selected: selected, source_pages: ids };
  const options = { selectedIds: new Set(ids), recheck: true };
  return previewKeep(core, steps).keepFromBase(intent, liveState(next), 'sr_base', options);
}

const publication = ({ rows, selected }) => ({
  kind: 'content_publish',
  operation_id: 'op_c',
  snapshot: rows,
  selected,
});

const LOOKUPS = {
  'live versions of the selected pages': (site) => classifySelected(publication(site), liveState(site.live)),
  'their prepared versions, once they are live': (site) => classifySelected(publication(site), liveState(site.next)),
  'edits a preview keeps': keepEveryEdit,
  'selected pages checked again in a newer preview': recheckEveryPage,
  'who prepared a kept page': ({ ids }) => {
    const of = preparedByOf({ operation_id: 'op_b', pages: ids, retained: [] }, 'sr_base');
    ids.forEach(of);
  },
  'Markdown a preview inherits': ({ live }) => {
    for (const { path, entry } of rowsOf(live)) inheritedMarkdown(live, path, entry, CONTRACT);
  },
  'reviewed versions of the prepared pages': ({ next, rows }) => {
    const prepared = rows.map((row) => ({ ...row, htmlContract: CONTRACT }));
    comparePrepared(prepared, { cr: next, pendingCode: null }, { preview: 'sr_base' });
  },
  'pages a migration removes': ({ live, ids }) => migrationPageSet({ cr: live }, [], ids),
  'changes between two releases': ({ live, next }) => changedPages(live, next),
  'live changes a waiting preview lacks': ({ live, next }) => liveChangesNotInPreview(live, next, live),
  'pages a sync changed': ({ rows }) => {
    const items = rows.map(({ page_id, path }) => ({
      native_id: page_id,
      page_id,
      path,
      digest: DIGEST,
      document: path,
    }));
    syncChanges(items, items, [], null);
  },
};

for (const [name, lookUp] of Object.entries(LOOKUPS)) {
  test(`${name}: each page is looked up, not searched for`, async () => {
    const at = async (pages) => {
      const site = siteOf(pages);
      return (await measure(() => lookUp(site))).work;
    };
    assertLinear(name, await at(SMALL), await at(LARGE), ['visited']);
  });
}

test('the edits a preview keeps are all of them, each with the operation that prepared it', async () => {
  const site = siteOf(30);
  const intentOf = (kept) => kept.map(({ entry }) => entry.page_id);
  const { kept } = await keepEveryEdit(site);
  assert.deepEqual(intentOf(kept), site.ids);
});

test('a page that a newer preview changed is refused when it is checked again', async () => {
  const site = siteOf(3);
  const { kept } = await recheckEveryPage(site);
  assert.deepEqual(kept, [], 'every page is replaced by its new version');
  const [first, ...others] = site.selected;
  const selected = [{ ...first, base_entry: DIGEST, snapshot_entry: DIGEST }, ...others];
  await assert.rejects(recheckEveryPage({ ...site, selected }), { code: 'PUBLISH_CONFLICT' });
});

test('of two stored rows with one page ID the first counts, as a search found it', () => {
  const retained = ['op_first', 'op_second'].map((operation) => ({ page_id: 'a', prepared_by: { operation } }));
  const of = preparedByOf({ operation_id: 'op_b', pages: [], retained }, 'sr_base');
  assert.deepEqual(of('a'), { operation: 'op_first' });
  assert.equal(of('b'), null);
});
