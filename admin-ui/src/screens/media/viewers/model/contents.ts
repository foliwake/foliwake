// What a model has in it, and the same in words.
import { type Box3, type BufferGeometry, InstancedMesh, Mesh, type Object3D, Vector3 } from 'three';

import { isDrawn } from './load-scene';

export interface ModelContents {
  /** Width, height and depth in metres, the unit of the format. */
  size: readonly [number, number, number];
  triangles: number;
  materials: number;
  animations: number;
}

const cornersOf = ({ index, attributes }: BufferGeometry): number => index?.count ?? attributes.position?.count ?? 0;

/** Lines and points have none. */
function trianglesOf(object: Object3D): number {
  if (!(object instanceof Mesh)) return 0;
  const copies = object instanceof InstancedMesh ? object.count : 1;
  return Math.floor(cornersOf(object.geometry) / 3) * copies;
}

export function contentsOf(scene: Object3D, box: Box3, animations: number): ModelContents {
  const materials = new Set<unknown>();
  let triangles = 0;
  scene.traverse((object) => {
    triangles += trianglesOf(object);
    if (isDrawn(object)) [object.material].flat().forEach((material) => materials.add(material));
  });
  const [width, height, depth] = box.getSize(new Vector3()).toArray();
  return { size: [width, height, depth], triangles, materials: materials.size, animations };
}
