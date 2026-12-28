// The light and the ground a model is looked at in: neutral, the same for every model, and with nothing of the file.
import {
  type Box3,
  type Camera,
  DirectionalLight,
  GridHelper,
  type Material,
  PMREMGenerator,
  Scene,
  type WebGLRenderer,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

import { aroundOf } from './view';

const ROOM_LIGHT = 0.8;
/** From over the left shoulder of whoever looks, so an edge is seen from every side. */
const KEY_LIGHT = 1.6;
const KEY_PLACE = [-1, 1.4, 1] as const;

const GRID_LINES = 12;
const GRID_COLOR = 0x5b625e;
const GRID_OPACITY = 0.35;

export interface Studio {
  scene: Scene;
  dispose: () => void;
}

/** Soft light from all sides, without which metal is black. */
function roomLight(renderer: WebGLRenderer) {
  const generator = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const target = generator.fromScene(room, 0.04);
  room.dispose();
  generator.dispose();
  return target;
}

/** The ground right under the model: which way is up, and whether it stands or floats. */
function groundUnder(box: Box3): GridHelper {
  const { center, radius } = aroundOf(box);
  const grid = new GridHelper(radius * 3, GRID_LINES, GRID_COLOR, GRID_COLOR);
  grid.position.set(center.x, box.min.y - radius * 0.002, center.z);
  const lines = grid.material as Material;
  lines.transparent = true;
  lines.opacity = GRID_OPACITY;
  lines.depthWrite = false;
  return grid;
}

export function studioFor(renderer: WebGLRenderer, camera: Camera, box: Box3): Studio {
  const scene = new Scene();
  const room = roomLight(renderer);
  const ground = groundUnder(box);
  const key = new DirectionalLight(0xffffff, KEY_LIGHT);
  key.position.set(...KEY_PLACE);
  camera.add(key, key.target);
  scene.environment = room.texture;
  scene.environmentIntensity = ROOM_LIGHT;
  scene.add(camera, ground);
  const dispose = () => {
    room.dispose();
    ground.dispose();
  };
  return { scene, dispose };
}
