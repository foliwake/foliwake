// What the dashboard looks at in a model file before a library reads it (admin-ui/src/screens/media/viewers/model/
// check.ts): a file that is wrong, too large for what it is, or made to harm is refused in words, and of a good one
// only what is shown goes on.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import sharp from 'sharp';

import { boxModel, boxParts, glb, packedBoxModel, picturedBox } from '../helpers/model.js';
import { importSource } from './ts-source.js';

const FOLDER = 'screens/media/viewers/model';
const { checkedModel } = await importSource(`${FOLDER}/check.ts`);
const { partsOf } = await importSource(`${FOLDER}/container.ts`);
const { imageFacts } = await importSource(`${FOLDER}/image-size.ts`);
const { MODEL_LIMITS } = await importSource(`${FOLDER}/limits.ts`);

const refuses = (file, message) => assert.throws(() => checkedModel(file), { name: 'ModelProblem', message });
const shownOf = (file) => partsOf(new Uint8Array(checkedModel(file).glb)).description;

/** A box whose description `change` changes. */
function changedBox(change) {
  const { description, binary } = boxParts();
  change(description);
  return glb(description, binary);
}

const solid = (width, height) => sharp({ create: { width, height, channels: 3, background: 'red' } });

describe('models, before they are drawn', () => {
  test('good files pass, plain and packed', async () => {
    for (const file of [boxModel(), await packedBoxModel()]) {
      const { glb: made, animations } = checkedModel(file);
      assert.equal(animations, 0);
      const { binary } = partsOf(new Uint8Array(made));
      assert.ok(partsOf(file).binary.equals(binary), 'its bytes are as they were');
    }
  });

  test('a file that is no GLB, cut off, of another version or without a readable description', () => {
    const { description, binary } = boxParts();
    const good = boxModel();
    refuses(Buffer.alloc(0), /damaged/);
    refuses(Buffer.from('a picture of a model'), /damaged/);
    refuses(good.subarray(0, 200), /not complete/);
    refuses(glb(description, binary, { stated: 4_000_000_000 }), /not complete/);
    refuses(glb(description, binary, { stated: 40 }), /damaged/);
    refuses(glb(description, binary, { version: 1 }), /another version/);
    refuses(glb('{"asset":', binary), /damaged/);
    refuses(glb('[]', binary), /damaged/);
    refuses(
      changedBox((box) => (box.asset.version = '1.0')),
      /damaged/,
    );
  });

  test('parts in other files, by any address', () => {
    for (const uri of ['https://example.com/mesh.bin', 'mesh.bin', '//example.com/a', 'data:;base64,AAAA', '']) {
      refuses(
        changedBox((box) => (box.buffers[0].uri = uri)),
        /in other files/,
      );
      refuses(
        changedBox((box) => (box.images = [{ uri }])),
        /in other files/,
      );
    }
    // A second buffer has no bytes in the file: the library would ask a server for them.
    refuses(
      changedBox((box) => {
        box.buffers.push({ byteLength: 288 });
        box.bufferViews[0].buffer = 1;
      }),
      /damaged/,
    );
  });

  test('ways to pack a model that are not read here, by name', () => {
    const using = (name, field) => changedBox((box) => (box[field] = [name]));
    for (const field of ['extensionsUsed', 'extensionsRequired']) {
      refuses(using('KHR_draco_mesh_compression', field), /packed with Draco/);
      refuses(using('KHR_texture_basisu', field), /KTX2/);
      refuses(using('EXT_mesh_gpu_instancing', field), /repeats a shape/);
    }
    refuses(using('EXT_something_new', 'extensionsRequired'), /“EXT_something_new”/);
    assert.equal(shownOf(using('EXT_something_new', 'extensionsUsed')).extensionsUsed, undefined);
  });

  test('a small file that unpacks to a lot, and one that draws a lot', async () => {
    refuses(
      changedBox((box) => box.accessors.push({ componentType: 5126, count: 1e9, type: 'VEC3' })),
      /unpacks to more/,
    );
    const { description, binary } = partsOf(await packedBoxModel());
    const [view] = description.bufferViews;
    view.extensions.EXT_meshopt_compression.count = 1e9;
    view.byteLength = 1e9 * view.byteStride;
    refuses(glb(description, binary), /unpacks to more/);
    const megabyte = Buffer.alloc(1_000_000);
    const again = Array.from({ length: 600 }, () => ({ buffer: 0, byteLength: megabyte.length }));
    refuses(glb({ ...boxParts().description, bufferViews: again }, megabyte), /unpacks to more/);
    refuses(
      changedBox((box) => {
        box.nodes = Array.from({ length: MODEL_LIMITS.parts + 1 }, () => ({ mesh: 0 }));
        box.scenes = [{ nodes: [...box.nodes.keys()] }];
      }),
      /more parts or triangles/,
    );
    // Measuring a model with bones goes through all its points at every place it stands, however few it draws.
    refuses(
      changedBox((box) => {
        const million = { componentType: 5120, count: 1_000_000, type: 'VEC3' };
        box.accessors.splice(0, 2, million, million);
        box.skins = [{ joints: [0] }];
        box.nodes = Array.from({ length: 31 }, () => ({ mesh: 0, skin: 0 }));
        box.scenes = [{ nodes: [...box.nodes.keys()] }];
      }),
      /more parts or triangles/,
    );
  });

  test('ways the library reads at a part of the file, whatever the file declares', () => {
    const asking = (part, name) => changedBox((box) => (part(box).extensions = { [name]: {} }));
    refuses(
      asking((box) => box.nodes[0], 'EXT_mesh_gpu_instancing'),
      /repeats a shape/,
    );
    refuses(
      asking((box) => box.meshes[0].primitives[0], 'KHR_draco_mesh_compression'),
      /packed with Draco/,
    );
    const unknown = asking((box) => box.nodes[0], 'EXT_something_new');
    assert.equal(shownOf(unknown).nodes[0].extensions, undefined);
  });

  test('numbers written as changes to others, and lists of one shape that differ in length', () => {
    const changes = { count: 1, indices: { bufferView: 0, componentType: 5123 }, values: { bufferView: 0 } };
    refuses(
      changedBox((box) => (box.accessors[0].sparse = changes)),
      /as changes to others/,
    );
    refuses(
      changedBox((box) => (box.accessors.at(-1).sparse = changes)),
      /as changes to others/,
    );
    const withOtherShape = changedBox((box) => {
      box.accessors.push({ ...box.accessors[0], sparse: changes });
      box.meshes[0].primitives[0].targets = [{ POSITION: box.accessors.length - 1 }];
    });
    assert.equal(shownOf(withOtherShape).meshes[0].primitives[0].targets, undefined);
    refuses(
      changedBox((box) => (box.accessors[1].count += 1)),
      /damaged/,
    );
    refuses(
      changedBox((box) => {
        box.accessors.push({ componentType: 5126, count: 5000, type: 'VEC4' });
        box.meshes[0].primitives[0].attributes.WEIGHTS_0 = box.accessors.length - 1;
      }),
      /damaged/,
    );
  });

  test('what the library would make larger than it is told: strips, fans and repeated shapes', () => {
    for (const mode of [5, 6]) {
      refuses(
        changedBox((box) => (box.meshes[0].primitives[0].mode = mode)),
        /strips or fans/,
      );
    }
    for (const mode of [0, 1, 4]) {
      assert.equal(shownOf(changedBox((box) => (box.meshes[0].primitives[0].mode = mode))).meshes.length, 1);
    }
  });

  test('a packed part that is not what it says it is', async () => {
    const { description, binary } = partsOf(await packedBoxModel());
    const packedOf = (view) => view.extensions.EXT_meshopt_compression;
    const changes = [
      (view) => (view.byteLength -= 4),
      (view) => (view.byteStride = 12),
      (view) => (packedOf(view).byteStride = 6),
      (view) => (packedOf(view).count = 23),
      (view) => (packedOf(view).count = 2 ** 52),
      (view) => (packedOf(view).mode = 'TRIANGLES'),
      (view) => (packedOf(view).mode = 'OTHER'),
      (view) => (packedOf(view).filter = 'QUATERNION'),
      (view) => (packedOf(view).filter = 'OTHER'),
    ];
    for (const change of changes) {
      // The second one: directions, of four bytes each.
      const changed = structuredClone(description);
      change(changed.bufferViews[1]);
      refuses(glb(changed, binary), /damaged/);
    }
    const filtered = structuredClone(description);
    packedOf(filtered.bufferViews[2]).filter = 'OCTAHEDRAL';
    refuses(glb(filtered, binary), /damaged/);
  });

  test('nodes that are no tree, and a tree without end', () => {
    const withNodes = (nodes) => changedBox((box) => (box.nodes = nodes));
    refuses(withNodes([{ mesh: 0, children: [0] }]), /damaged/);
    refuses(withNodes([{ children: [1] }, { mesh: 0, children: [0] }]), /damaged/);
    refuses(withNodes([{ children: [1, 2] }, { children: [2] }, { mesh: 0 }]), /damaged/);
    refuses(withNodes([{ children: [7] }]), /damaged/);
    const chain = Array.from({ length: 2000 }, (_, i) => ({ children: [i + 1] }));
    refuses(withNodes([...chain, { mesh: 0 }]), /more parts/);
  });

  test('nothing to look at', () => {
    refuses(
      changedBox((box) => (box.nodes = [{ name: 'empty' }])),
      /has no mesh/,
    );
    refuses(glb({ asset: { version: '2.0' } }), /has no mesh/);
  });

  test('fields of a wrong type, and places outside the file', () => {
    const changes = [
      (box) => (box.nodes = 5),
      (box) => (box.nodes = [null]),
      (box) => (box.meshes[0].primitives[0].attributes = 'x'),
      (box) => (box.meshes[0].primitives[0].indices = 99),
      (box) => (box.accessors[0].count = -1),
      (box) => (box.accessors[0].count = 1.5),
      (box) => (box.accessors[0].type = 'toString'),
      (box) => (box.bufferViews[0].byteOffset = 1e6),
      (box) => (box.bufferViews[0].byteLength = '9'),
      (box) => (box.extensionsUsed = [1]),
      (box) => (box.scene = 3),
      (box) => (box.asset = undefined),
    ];
    for (const change of changes) refuses(changedBox(change), /damaged/);
  });

  test('pictures: their type and size are told by their bytes', async () => {
    const png = await solid(8, 4).png().toBuffer();
    const { images } = shownOf(picturedBox(png, { mimeType: 'image/svg+xml' }));
    assert.deepEqual(images, [{ bufferView: 3, mimeType: 'image/png' }]);
    refuses(picturedBox(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), /PNG, JPEG, WebP/);
    refuses(picturedBox(png.subarray(0, 18)), /PNG, JPEG, WebP/);
    const huge = Buffer.from(png);
    huge.writeUInt32BE(60_000, 16);
    refuses(picturedBox(huge), /60000 × 4 pixels/);
    const large = Buffer.from(png);
    large.writeUInt32BE(8192, 16);
    large.writeUInt32BE(8192, 20);
    const { description, binary } = partsOf(picturedBox(large));
    description.samplers = [{}, {}, {}];
    description.textures = [0, 1, 2].map((sampler) => ({ source: 0, sampler }));
    refuses(glb(description, binary), /too large together/);
  });

  test('the size of every kind of picture', async () => {
    const made = {
      png: solid(321, 45).png(),
      jpeg: solid(321, 45).jpeg(),
      progressive: solid(321, 45).jpeg({ progressive: true }),
      webp: solid(321, 45).webp(),
      lossless: solid(321, 45).webp({ lossless: true }),
      transparent: solid(321, 45).ensureAlpha(0.5).webp(),
    };
    for (const [name, picture] of Object.entries(made)) {
      const { width, height } = imageFacts(await picture.toBuffer());
      assert.deepEqual({ width, height }, { width: 321, height: 45 }, name);
    }
    assert.equal(imageFacts(Buffer.alloc(0)), null);
  });

  test('what is not shown does not go on: cameras, lights, animations, other shapes and data of programs', () => {
    const file = changedBox((box) => {
      box.extensionsUsed = ['KHR_lights_punctual'];
      box.extensions = { KHR_lights_punctual: { lights: [{ type: 'point' }] } };
      box.cameras = [{ type: 'perspective' }];
      box.animations = [{ channels: [], samplers: [] }, {}];
      box.extras = { secret: true };
      box.materials[0].extras = { secret: true };
      Object.assign(box.nodes[0], { camera: 0, extras: {}, extensions: { KHR_lights_punctual: { light: 0 } } });
      Object.assign(box.meshes[0].primitives[0], { targets: [{ POSITION: 0 }] });
    });
    assert.equal(checkedModel(file).animations, 2);
    const shown = shownOf(file);
    assert.doesNotMatch(JSON.stringify(shown), /camera|light|animation|secret|extras|targets/);
    assert.deepEqual(shown.nodes, [{ mesh: 0 }]);
  });

  test('of the extensions of textures and materials, those that were checked go on', async () => {
    const png = await solid(8, 4).png().toBuffer();
    const { description, binary } = partsOf(picturedBox(png));
    const webp = { EXT_texture_webp: { source: 0 } };
    description.textures[0].extensions = { ...webp, EXT_texture_avif: { source: 99 } };
    description.materials[0].extensions = { KHR_materials_ior: { ior: 2 }, EXT_materials_bump: { bumpTexture: {} } };
    const { textures, materials } = shownOf(glb(description, binary));
    assert.deepEqual(textures, [{ source: 0, extensions: webp }]);
    assert.deepEqual(materials[0].extensions, { KHR_materials_ior: { ior: 2 } });
  });
});
