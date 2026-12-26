// The invariants of an import, over every point where it can be stopped and over what people do meanwhile
// (docs/contracts/media-catalog.md §13):
//
//   - after any stop, the same plan run again ends with exactly one item for each row, the one the plan names;
//   - a run that has nothing left to do sends nothing;
//   - an item is a row's only by its id: the same path or the same bytes prove nothing;
//   - what people changed meanwhile stays as they left it, and only `verify` judges it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { ImportError } from '../../dist/asset-import/plan.js';
import { verifyPlan } from '../../dist/asset-import/verify.js';
import { newRequest } from '../core/media-site.js';
import { Killed, T, importSite, killedAt, newPicture, page, samplePages } from './import-site.js';

let t;
let sample;
beforeEach(async () => {
  t = await importSite();
  sample = await samplePages();
  await t.write(sample);
  await t.goLive();
}, T);
afterEach(() => t?.close());

const DAY = 24 * 60 * 60 * 1000;
const count = (rows, wanted) => rows.filter(({ outcome }) => outcome === wanted).length;
const rowAt = (plan, to) => plan.rows.find((row) => row.to === to);
const change = (item) => ({ site: 'a', request: newRequest(), item: `~${item.id}`, rev: item.rev });
const itemOf = (id) => t.author.media.get({ site: 'a', item: `~${id}` });

/** The server, with a count of what is sent to it. */
function counted(server) {
  const sent = { uploads: 0, creates: 0 };
  return {
    sent,
    server: {
      ...server,
      upload: (...args) => ((sent.uploads += 1), server.upload(...args)),
      create: (...args) => ((sent.creates += 1), server.create(...args)),
    },
  };
}

/** Exactly the items of the plan, and a run that has nothing to do. */
async function requireDone(plan) {
  const ids = (await t.items()).map(({ id }) => id).sort();
  assert.deepEqual(ids, plan.rows.map(({ item }) => item).sort());
  const { sent, server } = counted(t.server);
  assert.equal(count(await t.apply(plan, {}, server), 'there'), plan.rows.length);
  assert.deepEqual(sent, { uploads: 0, creates: 0 });
  assert.deepEqual((await verifyPlan(t.server, plan)).differences, []);
}

/** The second row is the victim: one row is done before it, two are not begun. */
const POINTS = {
  'before the upload': 1,
  'after the upload': 1,
  'after the create, its answer lost': 2,
};

for (const [point, there] of Object.entries(POINTS)) {
  test(`killed ${point}: the next run goes on and makes nothing twice`, T, async () => {
    const plan = await t.plan();
    const killed = killedAt(t.server, point, plan.rows[1].sha256);
    await assert.rejects(t.apply(plan, {}, killed), Killed);
    assert.equal((await t.items()).length, there);
    const rows = await t.apply(plan);
    assert.deepEqual([count(rows, 'there'), count(rows, 'made')], [there, 4 - there]);
    await requireDone(plan);
  });
}

const stopAfter = (rows) => ({
  onRow: (_row, done) => {
    if (done === rows) throw new Killed('between rows');
  },
});

test('killed between two rows', T, async () => {
  const plan = await t.plan();
  await assert.rejects(t.apply(plan, stopAfter(2)), Killed);
  assert.equal((await t.items()).length, 2);
  assert.equal(count(await t.apply(plan), 'made'), 2);
  await requireDone(plan);
});

test('a plan older than a day makes nothing more, and a new one takes over what is there', T, async () => {
  const plan = await t.plan();
  await assert.rejects(t.apply(plan, stopAfter(2)), Killed);
  const { sent, server } = counted(t.server);
  const late = await t.apply(plan, { now: () => Date.now() + DAY + 60_000 }, server);
  assert.deepEqual([count(late, 'there'), count(late, 'skipped')], [2, 2]);
  assert.match(late.find(({ outcome }) => outcome === 'skipped').why, /24 hours/);
  assert.deepEqual(sent, { uploads: 0, creates: 0 });

  const next = await t.plan();
  const taken = next.rows.filter(({ request }) => request === null);
  assert.deepEqual(taken.map(({ item }) => item).sort(), (await t.items()).map(({ id }) => id).sort());
  await t.apply(next);
  await requireDone(next);
});

test('an item a person renamed and described between two runs is done, and stays so', T, async () => {
  const plan = await t.plan();
  await assert.rejects(t.apply(plan, stopAfter(1)), Killed);
  const [{ item: id }] = plan.rows;
  const { item: moved } = await t.author.media.move({ ...change(await itemOf(id)), to: 'renamed/by-hand' });
  await t.author.media.edit({ ...change(moved), title: 'By hand' });
  await t.apply(plan);
  const now = await itemOf(id);
  assert.deepEqual([now.path, now.title], ['renamed/by-hand', 'By hand']);
  await requireDone(plan); // the old path still names the item
});

test('an item that got another picture meanwhile is left alone, and fails the verification', T, async () => {
  const plan = await t.plan();
  await assert.rejects(t.apply(plan, stopAfter(1)), Killed);
  const [row] = plan.rows;
  const file = await t.upload('a', await newPicture());
  await t.author.media.addVersion({ ...change(await itemOf(row.item)), file });
  assert.equal(count(await t.apply(plan), 'skipped'), 0);
  assert.equal((await itemOf(row.item)).current, 2);
  const { differences } = await verifyPlan(t.server, plan);
  assert.equal(differences.length, plan.uses.filter(({ to }) => to === row.to).length);
  assert.match(differences[0].why, /other bytes/);
});

test('the same picture at the same path under another id is not the row, and fails the verification', T, async () => {
  const plan = await t.plan();
  const row = rowAt(plan, 'signs/yield');
  const other = await t.person('signs/yield', sample.art['default/signs/yield']);
  const rows = await t.apply(plan);
  assert.deepEqual([count(rows, 'made'), count(rows, 'skipped')], [3, 1]);
  assert.equal((await t.server.resolve([`~${row.item}`]))[0].item, null);
  const { differences } = await verifyPlan(t.server, plan);
  assert.deepEqual(
    differences.map(({ page: at, use }) => [at, use.occ]),
    [
      ['/signs', 'body:image:1'],
      ['/signs', 'body:image:2'],
    ],
  );
  assert.ok(differences.every(({ why }) => why.includes(other.id)));
});

test('taken between the look at the catalog and the create: skipped by the answer of the server', T, async () => {
  const plan = await t.plan();
  const row = rowAt(plan, 'signs/yield');
  const upload = async (file, bytes) => {
    if (file.sha256 === row.sha256) await t.person('signs/yield', sample.art['default/signs/yield']);
    return t.server.upload(file, bytes);
  };
  const rows = await t.apply(plan, {}, { ...t.server, upload });
  assert.match(rows.find(({ outcome }) => outcome === 'skipped').why, /another item/);
  assert.equal(count(rows, 'made'), 3);
});

test('the plan names a twin of its bytes; one is no reason against a row, whenever it came', T, async () => {
  await t.person('elsewhere/yield', sample.art['default/signs/yield']);
  const plan = await t.plan();
  assert.deepEqual(plan.report.sameBytes, [['elsewhere/yield', 'signs/yield']]);
  await t.person('elsewhere/stop', sample.art['default/signs/stop']);
  assert.equal(count(await t.apply(plan), 'made'), 4);
  assert.deepEqual((await verifyPlan(t.server, plan)).differences, []);
});

test('an item another run of the plan made just now is there, not in the way', T, async () => {
  const plan = await t.plan();
  let asked = 0;
  const resolve = async (names) => {
    asked += 1;
    if (asked === 2) await t.apply(plan); // between the look for the ids and the look for the paths
    return t.server.resolve(names);
  };
  assert.equal(count(await t.apply(plan, {}, { ...t.server, resolve }), 'there'), 4);
  await requireDone(plan);
});

test('a publish while the import runs ends it as not finished', T, async () => {
  const plan = await t.plan();
  const publishAfter = (row) => {
    let done = 0;
    const create = async (input) => {
      const answer = await t.server.create(input);
      done += 1;
      if (done === row) {
        await writeFile(path.join(t.root, 'other.md'), page('other', 'Another page.'));
        await t.goLive();
        await rm(path.join(t.root, 'other.md'));
      }
      return answer;
    };
    return { ...t.server, create };
  };
  await assert.rejects(t.apply(plan, {}, publishAfter(2)), /not finished: 2 of 4/);
  assert.equal((await t.items()).length, 2);
});

test('a publish after the last row is seen too', T, async () => {
  const plan = await t.plan();
  let rows = 0;
  const release = async () => (rows === 4 ? 'sr_another' : plan.live);
  const onRow = () => (rows += 1);
  await assert.rejects(t.apply(plan, { onRow }, { ...t.server, release }), /not finished/);
});

test('the catalog is verified at one state, not at a mix of two', T, async () => {
  const plan = await t.plan();
  await t.apply(plan);
  const [first] = plan.rows;
  let readings = 0;
  const resolve = async (names) => {
    readings += 1;
    const answer = await t.server.resolve(names);
    if (readings === 1) {
      const file = await t.upload('a', await newPicture());
      await t.author.media.addVersion({ ...change(await itemOf(first.item)), file });
    }
    return answer;
  };
  const { differences } = await verifyPlan({ ...t.server, resolve }, plan);
  assert.ok(differences.length > 0 && differences.every(({ why }) => /other bytes/.test(why)));
  assert.equal(readings, 3);
  let rev = 0;
  const restless = async (names) =>
    (await t.server.resolve(names)).map((each) => ({ ...each, item: { ...each.item, rev: (rev += 1) } }));
  await assert.rejects(verifyPlan({ ...t.server, resolve: restless }, plan), /kept changing/);
});

test('a path that names another picture blocks the plan', T, async () => {
  await t.person('signs/yield', await newPicture());
  const plan = await t.plan();
  assert.deepEqual(
    plan.blocked.map(({ code }) => code),
    ['PATH_TAKEN'],
  );
  await assert.rejects(t.apply(plan), ImportError);
  await assert.rejects(verifyPlan(t.server, plan), ImportError);
});

test('another content state is refused before anything is sent', T, async () => {
  const plan = await t.plan();
  await writeFile(path.join(t.root, 'stop.md'), page('stop', '![Stop](art:signs/stop) more'));
  await assert.rejects(t.apply(plan), /not what the plan was made from/);
  assert.deepEqual(await t.items(), []);
});
