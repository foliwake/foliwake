// Gives back what a model holds of the memory of the graphics card: three.js frees none of it by itself.
import { type Material, type Object3D, SkinnedMesh, Texture } from 'three';

import { isDrawn } from './load-scene';

function releaseMaterial(material: Material): void {
  for (const value of Object.values(material)) if (value instanceof Texture) value.dispose();
  material.dispose();
}

export function releaseModel(model: Object3D): void {
  model.traverse((object) => {
    if (!isDrawn(object)) return;
    object.geometry.dispose();
    [object.material].flat().forEach(releaseMaterial);
    if (object instanceof SkinnedMesh) object.skeleton.dispose();
  });
}
