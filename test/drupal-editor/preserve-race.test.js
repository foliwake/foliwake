// Preview-preserve: configured sources pin and materialise the content
// root BEFORE the publisher is opened (and the store capability probe runs in between), so the
// baseline that proves a removal must be read by the caller before that pin. Real CLI path and
// the runContentOperation path (the integration Update) on the local SeaweedFS (fresh
// foliwake-test-* bucket), with a Docs-like fixture source. The race is ordered by holding the
// loser's first capability-probe request (after its pin, before publisher.preview).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { A, createHarness, skipReason as skip } from './harness.js';

describe('preview-preserve: a page added after the loser pinned its sources survives (configured sources)', { skip }, () => {
  let h;
  const realFetch = globalThis.fetch;
  before(async () => {
    h = await createHarness({ extraSources: [{ id: 'gdocs', owns: ['/company'] }] });
    const initial = await h.cli('sync');
    assert.equal(initial.code, 0, JSON.stringify(initial.json));
    assert.equal((await h.cli('preview')).code, 0);
  });
  after(async () => {
    globalThis.fetch = realFetch;
    await h?.close();
  });
  const preview = async () => {
    const get = async (key) => JSON.parse((await h.store.get(key)).body.toString('utf8'));
    const ref = await get('refs/preview.json');
    const sr = await get(`preview/site-releases/${ref.site_release}.json`);
    return { ref, sr, entries: (await get(`preview/content-releases/${sr.content_release}.json`)).entries };
  };
  // Runs `during` once, when the next site-binding read is sent (the loser has pinned).
  // Speed W1/W2: the hook is the loser's site-binding read (store `site.json`), in the same window
  // as its capability probe used to be — after its pin, before publisher.preview. A long-lived
  // process now reuses a successful probe (and a held probe request would also hold the winner,
  // which joins that probe), so the probe is no longer a reliable hook.
  const onNextProbe = (during) => {
    let raced = false;
    globalThis.fetch = async (input, options) => {
      const url = typeof input === 'string' ? input : input.url;
      if (!raced && /\/site\.json$/.test(new URL(url).pathname)) {
        raced = true;
        await during();
      }
      return realFetch(input, options);
    };
    return () => raced;
  };
  const addDoc = async (items, revision) => {
    await h.writeExtra('gdocs', items, revision);
    const synced = await h.cli('sync', ['gdocs']);
    assert.equal(synced.code, 0, JSON.stringify(synced.json));
    return synced.json.results.flatMap((r) => r.items);
  };

  test('real CLI: `preview <article>` racing a newer preview that adds /company/new keeps it', async () => {
    const synced = await h.cli('sync');
    const article = synced.json.results.flatMap((r) => r.items).find((i) => i.path === '/articles/a').page_id;
    let winner = null;
    const raced = onNextProbe(async () => {
      const items = await addDoc([{ nativeId: 'doc:new', path: '/company/new', title: 'New page', body: 'Added after B pinned sources' }], 'new1');
      winner = await h.cli('preview', [items.find((i) => i.path === '/company/new').page_id]);
      assert.equal(winner.code, 0, JSON.stringify(winner.json));
    });
    const loser = await h.cli('preview', [article]);
    globalThis.fetch = realFetch;
    assert.ok(raced(), 'interleaved after the loser pinned (its binding check)');
    assert.equal(loser.code, 0, JSON.stringify(loser.json));
    assert.ok(!/no longer in any source/.test(loser.json?.message ?? ''), loser.json?.message);
    const now = await preview();
    assert.ok(now.entries['/company/new'], 'the newer page survives');
    assert.equal(now.sr.retained_from, winner.json.siteRelease, 'the loser composed on the winner');
  });

  test('integration Update (runContentOperation): racing a newer preview that adds /company/later keeps it', async () => {
    await h.save(A.uuid, { title: 'Article A race' });
    let winner = null;
    const raced = onNextProbe(async () => {
      const items = await addDoc([
        { nativeId: 'doc:new', path: '/company/new', title: 'New page', body: 'Added after B pinned sources' },
        { nativeId: 'doc:later', path: '/company/later', title: 'Later page', body: 'Added during the Update' },
      ], 'new2');
      winner = await h.cli('preview', [items.find((i) => i.path === '/company/later').page_id]);
      assert.equal(winner.code, 0, JSON.stringify(winner.json));
    });
    const upd = await h.update([A]);
    globalThis.fetch = realFetch;
    assert.ok(raced(), 'interleaved after the Update pinned (its binding check)');
    assert.equal(upd.state, 'preview-ready', JSON.stringify(upd.error));
    const now = await preview();
    assert.ok(now.entries['/company/later'] && now.entries['/company/new'], 'both newer pages survive');
    assert.equal(now.ref.site_release, upd.reviewTarget.previewRelease);
  });

  test('real deletion through the CLI: a page removed from its source (and synced) before the pin is dropped', async () => {
    await addDoc([{ nativeId: 'doc:new', path: '/company/new', title: 'New page', body: 'Added after B pinned sources' }], 'del1'); // /company/later removed
    const synced = await h.cli('sync');
    const article = synced.json.results.flatMap((r) => r.items).find((i) => i.path === '/articles/a').page_id;
    const result = await h.cli('preview', [article]);
    assert.equal(result.code, 0, JSON.stringify(result.json));
    assert.match(result.json.message, /no longer in any source were not kept/);
    const now = await preview();
    assert.equal(now.entries['/company/later'], undefined, 'removed from its source: dropped');
    assert.ok(now.entries['/company/new']);
  });
});
