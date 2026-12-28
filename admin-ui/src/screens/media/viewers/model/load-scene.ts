// Has three.js read a checked file. Nothing is fetched for it: the file is whole, and an address of anything else is
// refused here once more.
import {
  Box3,
  type BufferGeometry,
  type Group,
  LoadingManager,
  type Mesh,
  type Object3D,
  TextureLoader,
  Vector3,
} from 'three';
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

/**
 * The pictures inside a file. GLTFLoader shows a model without a picture that fails and forgets the address it made for
 * it, so both are seen to here.
 */
class OwnPictures extends TextureLoader {
  hasFailed = false;

  override load(...[url, onLoad, onProgress, onError]: Parameters<TextureLoader['load']>) {
    const fail = () => {
      this.hasFailed = true;
      URL.revokeObjectURL(url);
    };
    try {
      return super.load(url, onLoad, onProgress, (error) => {
        fail();
        onError?.(error);
      });
    } catch (error) {
      fail();
      throw error;
    }
  }
}

function loaderWith(manager: LoadingManager, pictures: OwnPictures): GLTFLoader {
  const loader = new GLTFLoader(manager);
  loader.setMeshoptDecoder(meshoptDecoder as unknown as Parameters<GLTFLoader['setMeshoptDecoder']>[0]);
  loader.register((parser) => {
    // Otherwise pictures are fetched, and the policy of the page lets an <img> have such an address, not a fetch.
    parser.textureLoader = pictures;
    return { name: 'pictures-by-img' };
  });
  return loader;
}

export const isDrawn = (object: Object3D): object is Mesh => 'geometry' in object && 'material' in object;

/** Goes through the points themselves: what the file says of its size may be wrong. */
function measureShape(shape: BufferGeometry): void {
  shape.computeBoundingBox();
  shape.computeBoundingSphere();
}

/** A shape that stands in many places is measured once, and so are points that many shapes share. */
function measured(scene: Group): Box3 {
  scene.updateMatrixWorld(true);
  const byPoints = new Map<unknown, BufferGeometry>();
  scene.traverse((object) => {
    if (!isDrawn(object)) return;
    const { geometry } = object;
    const same = byPoints.get(geometry.attributes.position);
    if (same === undefined) {
      measureShape(geometry);
      byPoints.set(geometry.attributes.position, geometry);
    } else {
      geometry.boundingBox = same.boundingBox;
      geometry.boundingSphere = same.boundingSphere;
    }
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
  const manager = ownOnly();
  const pictures = new OwnPictures(manager);
  const { scene } = await loaderWith(manager, pictures).parseAsync(glb, '');
  if (pictures.hasFailed) throw new ModelProblem('A picture in it is damaged.');
  const box = measured(scene);
  refuseUnseen(box);
  return { scene, box };
}
