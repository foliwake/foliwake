// What a code release refuses for references to entities (structured-content.md §2.5, §5.3, §7): a `display` that
// names a private field, and a name that is both a reference kind and a collection while both providers exist. The
// private objects of bindings are served by no route.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { assetKeyOf } from '@foliwake/origin/asset-urls';
import { projectFiles } from 'create-foliwake';

import { HTML_CONTRACT } from '../../dist/content/index.js';
import { buildCodeRelease } from '../../dist/publish/code.js';
import { isCapturedInput } from '../../dist/publish/git.js';

const T = { timeout: 60_000 };

const model = (display) =>
  JSON.stringify({
    schema: 'foliwake-model/1',
    key: 'id',
    fields: [
      { name: 'id', type: 'string', public: true },
      { name: 'title', type: 'string', public: true },
      { name: 'note', type: 'string' },
    ],
    display,
  });
const COLLECTION = JSON.stringify({
  schema: 'foliwake-collection/1',
  model: 'event',
  from: { path: 'data/events.json' },
  rows: { acknowledge: 'every row of events is public' },
});
const KIND = JSON.stringify({
  schema: 'foliwake-references/1',
  render: 'term',
  pattern: '^[a-z-]+$',
  sets: { '*': {} },
});

async function release(changes) {
  const target = path.join(os.tmpdir(), 'foliwake-entity-code-fixture');
  const files = await projectFiles({ template: 'examples', target, siteId: null });
  const map = new Map(files.filter((f) => isCapturedInput(f.path)).map((f) => [f.path, f.bytes]));
  for (const [file, text] of Object.entries(changes)) map.set(file, Buffer.from(text));
  return buildCodeRelease({ inputs: map, htmlContract: HTML_CONTRACT });
}

test('a display that names a private field refuses the code release', T, async () => {
  const ok = await release({ 'models/event.json': model({ label: 'title' }), 'collections/events.json': COLLECTION });
  assert.equal(ok.problems, undefined, JSON.stringify(ok.problems));
  const leak = await release({ 'models/event.json': model({ label: 'note' }), 'collections/events.json': COLLECTION });
  assert.match(leak.problems.join('\n'), /COLLECTION_NOT_PUBLIC: models\/event\.json \$\.display\.label/);
});

test('a name that is both a reference kind and a collection refuses the code release', T, async () => {
  const files = { 'models/event.json': model({ label: 'title' }), 'collections/events.json': COLLECTION };
  const clash = await release({ ...files, 'references/events.json': KIND });
  assert.match(clash.problems.join('\n'), /"events" is both a reference kind and a collection/);
  const apart = await release({ ...files, 'references/places.json': KIND });
  assert.equal(apart.problems, undefined, JSON.stringify(apart.problems));
});

test('no route serves the private objects of bindings', T, () => {
  assert.equal(assetKeyOf(`/bindings/v1/entities/uses/${'a'.repeat(64)}.json`), null);
  assert.equal(assetKeyOf(`/bindings/v1/evidence/sr_${'a'.repeat(32)}.json`), null);
});
