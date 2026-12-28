// The light and the ground a model is looked at in: neutral, the same for every model, and with nothing of the file.
import {
  type Box3,
  type Camera,
  DirectionalLight,
  GridHelper,
  type Material,
  PMREMGenerator,
  Scene,
  type Texture,
  type WebGLRenderer,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

import { Held } from './held';
import { aroundOf } from './view';

const ROOM_LIGHT = 0.8;
/** From over the left shoulder of whoever looks, so an edge is seen from every side. */
const KEY_LIGHT = 1.6;
const KEY_PLACE = [-1, 1.4, 1] as const;

const GRID_LINES = 12;
const GRID_COLOR = 0x5b625e;
const GRID_OPACITY = 0.35;

/** Soft light from all sides, without which metal is black. */
function roomLight(renderer: WebGLRenderer, held: Held): Texture {
  // Both are needed for this only.
  const making = new Held();
  try {
    const generator = new PMREMGenerator(renderer);
    making.add(() => generator.dispose());
    const room = new RoomEnvironment();
    making.add(() => room.dispose());
    const target = generator.fromScene(room, 0.04);
    held.add(() => target.dispose());
    return target.texture;
  } finally {
    making.release();
  }
}

/** The ground right under the model: which way is up, and whether it stands or floats. */
function groundUnder(box: Box3, held: Held): GridHelper {
  const { center, radius } = aroundOf(box);
  const grid = new GridHelper(radius * 3, GRID_LINES, GRID_COLOR, GRID_COLOR);
  held.add(() => grid.dispose());
  grid.position.set(center.x, box.min.y - radius * 0.002, center.z);
  const lines = grid.material as Material;
  lines.transparent = true;
  lines.opacity = GRID_OPACITY;
  lines.depthWrite = false;
  return grid;
}

export function studioFor(renderer: WebGLRenderer, camera: Camera, box: Box3, held: Held): Scene {
  const scene = new Scene();
  const key = new DirectionalLight(0xffffff, KEY_LIGHT);
  key.position.set(...KEY_PLACE);
  camera.add(key, key.target);
  scene.environment = roomLight(renderer, held);
  scene.environmentIntensity = ROOM_LIGHT;
  scene.add(camera, groundUnder(box, held));
  return scene;
}
