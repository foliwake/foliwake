// Has three.js read a checked file. Nothing is fetched for it: the file is whole, and an address of anything else is
// refused here once more.
import { Box3, type Group, LoadingManager, type Mesh, type Object3D, TextureLoader, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

import { meshoptDecoder } from './meshopt';
import { ModelProblem } from './problem';

/** Metres. Beyond these the numbers of the graphics card are too coarse to draw anything. */
const FARTHEST = 1e9;
const SMALLEST = 1e-6;

/** Pictures inside a file are read through such an address, which names memory of this page. */
const OWN = 'blob:';

function ownOnly(): LoadingManager {
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    if (!url.startsWith(OWN)) throw new ModelProblem('Parts of it are in other files, which are not read here.');
    return url;
  });
  return manager;
}

function loaderOf(): GLTFLoader {
  const loader = new GLTFLoader(ownOnly());
  loader.setMeshoptDecoder(meshoptDecoder as unknown as Parameters<GLTFLoader['setMeshoptDecoder']>[0]);
  loader.register((parser) => {
    // Otherwise pictures are fetched, and the policy of the page lets an <img> have such an address, not a fetch.
    parser.textureLoader = new TextureLoader(parser.options.manager);
    return { name: 'pictures-by-img' };
  });
  return loader;
}

export const isDrawn = (object: Object3D): object is Mesh => 'geometry' in object && 'material' in object;

/** Measures every shape itself: what the file says of its size may be wrong. */
function measured(scene: Group): Box3 {
  scene.updateMatrixWorld(true);
  scene.traverse((object) => {
    if (!isDrawn(object)) return;
    object.geometry.computeBoundingBox();
    object.geometry.computeBoundingSphere();
  });
  return new Box3().setFromObject(scene);
}

function refuseUnseen(box: Box3): void {
  const numbers = [...box.min.toArray(), ...box.max.toArray()];
  // The box of nothing reaches from infinity to minus infinity, that of a broken number is none.
  if (!numbers.every(Number.isFinite)) throw new ModelProblem('Its points have no place that could be drawn.');
  if (numbers.some((each) => Math.abs(each) > FARTHEST)) {
    throw new ModelProblem('Its points are too far apart to be drawn.');
  }
  if (box.getSize(new Vector3()).length() < SMALLEST) throw new ModelProblem('All its points are in one place.');
}

export interface LoadedScene {
  scene: Group;
  box: Box3;
}

export async function loadScene(glb: ArrayBuffer): Promise<LoadedScene> {
  const { scene } = await loaderOf().parseAsync(glb, '');
  const box = measured(scene);
  refuseUnseen(box);
  return { scene, box };
}
