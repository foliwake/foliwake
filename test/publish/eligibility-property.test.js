// The main property through the real publisher: after every operation of a random sequence (publish,
// unpublish, full rollback, code promotion, code rollback, preview, migration prepare and commit), the
// head's eligibility index of each channel equals the independent walk of its chain, and its root is the
// canonical root of that set. Seeded: a failure names its seed and step.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { seeded } from '../eligibility-index/helpers.js';
import { assertIndexMatchesWalk } from '../eligibility-index/store-helpers.js';
import { cleanupAll, commitCode, editFile, live, readJson, setup, writeContent } from './helpers.js';

after(cleanupAll);

const DATA = { allow: [], maxReleaseBytes: 50 * 1024 * 1024 };
const PAGES = ['p1', 'p2', 'p3', 'p4'];
const pick = (random, list) => list[Math.floor(random() * list.length)];
const ACCEPTED = new Set(['committed', 'done', 'noop']);
/** Refusals an operation of the sequence may meet by design, by operation: nothing else is accepted. */
const EXPECTED_REFUSALS = { preview: new Set(['PUBLISH_PREVIEW_RECONCILE']) };
const expected = (name, result) => ACCEPTED.has(result.state) || EXPECTED_REFUSALS[name]?.has(result.code);

async function writeAudioPage(ws, id, random) {
  await mkdir(path.join(ws, 'content', 'audio'), { recursive: true });
  const names = Array.from({ length: 1 + Math.floor(random() * 2) }, () => randomBytes(4).toString('hex'));
  for (const name of names) {
    await writeFile(
      path.join(ws, 'content', 'audio', `${name}.mp3`),
      Buffer.concat([Buffer.from('ID3'), randomBytes(32)]),
    );
  }
  const links = names.map((name) => `[${name}](./audio/${name}.mp3)`).join('\n\n');
  await writeContent(ws, `${id}.md`, `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${id}\n\n${links}\n`);
}

/** The operations of the sequence, each returning the publisher's result. */
function operations({ ws, publisher }, random, state) {
  const newCode = async () => {
    await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* ${randomBytes(4).toString('hex')} */\n`);
    commitCode(ws, 'code');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    state.codes.push(prepared.codeRelease);
    return prepared.codeRelease;
  };
  return {
    async publish() {
      const id = pick(random, PAGES);
      await writeAudioPage(ws, id, random);
      state.published.add(id);
      return publisher.publish({ pages: [id], requestedBy: 'test' });
    },
    async unpublish() {
      const id = pick(random, [...state.published]);
      if (!id) return null;
      state.published.delete(id);
      return publisher.unpublish({ pages: [id], requestedBy: 'test' });
    },
    async rollback() {
      const to = pick(random, state.releases);
      const result = await publisher.rollback({ to, requestedBy: 'test' });
      state.published = new Set(Object.values((await live(state.store)).cr.entries).map((entry) => entry.page_id));
      return result;
    },
    async promote() {
      return publisher.promoteCode({ codeRelease: await newCode(), requestedBy: 'test' });
    },
    async rollbackCode() {
      return publisher.rollbackCode({ to: pick(random, state.codes), requestedBy: 'test' });
    },
    async preview() {
      const id = pick(random, PAGES);
      await writeAudioPage(ws, id, random);
      return publisher.preview({ pages: [id], requestedBy: 'test' });
    },
    async migration() {
      const code = await newCode();
      const prepared = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
      if (!ACCEPTED.has(prepared.state)) return prepared;
      await checkPreview(state.store, 'migration prepare');
      return publisher.commitMigration({ preview: prepared.siteRelease, requestedBy: 'test' });
    },
  };
}

async function checkPreview(store, label) {
  const ref = await store.get('refs/preview.json');
  if (ref.status !== 'ok') return;
  const id = JSON.parse(ref.body.toString('utf8')).site_release;
  await assertIndexMatchesWalk(store, 'preview', id, undefined, label);
}

const WEIGHTS = [
  ['publish', 5],
  ['unpublish', 1],
  ['rollback', 2],
  ['promote', 1],
  ['rollbackCode', 1],
  ['preview', 2],
  ['migration', 1],
];

function chooseOperation(random) {
  const total = WEIGHTS.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = random() * total;
  for (const [name, weight] of WEIGHTS) if ((roll -= weight) < 0) return name;
  return 'publish';
}

for (const seed of [101, 202]) {
  test(`publisher property, seed ${seed}: index == walk on both channels after every operation`, async () => {
    const random = seeded(seed);
    const site = await setup({ data: DATA });
    const state = {
      store: site.store,
      published: new Set(),
      releases: [site.init.siteRelease],
      codes: [site.init.codeRelease],
    };
    const ops = operations(site, random, state);
    for (let step = 0; step < 24; step += 1) {
      const name = chooseOperation(random);
      const result = await ops[name]();
      const label = `seed ${seed} step ${step} (${name})`;
      if (result) assert.ok(expected(name, result), `${label}: ${JSON.stringify(result)}`);
      const head = (await readJson(site.store, 'refs/live.json')).site_release;
      if (!state.releases.includes(head)) state.releases.push(head);
      await assertIndexMatchesWalk(site.store, 'live', head, undefined, label);
      await checkPreview(site.store, label);
    }
    const kinds = new Set();
    for (let id = (await readJson(site.store, 'refs/live.json')).site_release; id;) {
      const sr = await readJson(site.store, `site-releases/${id}.json`);
      kinds.add(sr.operation.kind);
      id = sr.parent;
    }
    console.log(`seed ${seed}: live kinds ${[...kinds].sort().join(', ')}`);
    assert.ok(kinds.size >= 4, `the sequence covered several writers: ${[...kinds].join(', ')}`);
    site.publisher.close();
  });
}
