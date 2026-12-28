// What three.js makes of a checked file (admin-ui/src/screens/media/viewers/model/load-scene.ts): no more than the check
// counted, and the points of a shape are gone through once, wherever and however often it stands.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BufferGeometry } from 'three';

import { boxParts, glb } from '../helpers/model.js';
import { importSource } from './ts-source.js';

const FOLDER = 'screens/media/viewers/model';
const { checkedModel } = await importSource(`${FOLDER}/check.ts`);
const { loadScene } = await importSource(`${FOLDER}/load-scene.ts`);

const load = (description, binary) => loadScene(checkedModel(glb(description, binary)).glb);

test('a shape in many places, in parts that share their points, is measured once', async (t) => {
  const { description, binary } = boxParts([2, 1, 4]);
  const [whole] = description.meshes[0].primitives;
  description.accessors.push({ ...description.accessors[2], count: 6 });
  description.meshes[0].primitives.push({ ...whole, indices: 3 });
  description.nodes = Array.from({ length: 50 }, (_, i) => ({ mesh: 0, translation: [i, 0, 0] }));
  description.scenes = [{ nodes: [...description.nodes.keys()] }];
  const measured = t.mock.method(BufferGeometry.prototype, 'computeBoundingBox');
  const { box } = await load(description, binary);
  assert.equal(measured.mock.callCount(), 1);
  assert.deepEqual(
    [box.min.toArray(), box.max.toArray()],
    [
      [-1, -0.5, -2],
      [50, 0.5, 2],
    ],
  );
});

test('its size is that of its points, whatever the file says', async () => {
  const { description, binary } = boxParts([2, 1, 4]);
  Object.assign(description.accessors[0], { min: [-1e6, 0, 0], max: [1e6, 0, 0] });
  const { box } = await load(description, binary);
  assert.deepEqual(box.max.toArray(), [1, 0.5, 2]);
});
