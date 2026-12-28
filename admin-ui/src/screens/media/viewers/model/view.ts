// Where a model is looked at from. What is around it, and the place that shows all of it.
import { type Box3, MathUtils, type PerspectiveCamera, Sphere, Vector3 } from 'three';

/** The ball around a model. */
export interface Around {
  center: Vector3;
  radius: number;
}

export interface ModelView {
  around: Around;
  /** Where the camera stands, and the point it looks at. */
  position: Vector3;
  target: Vector3;
}

/** From the front, a little from its left side and from above. */
const FROM = new Vector3(0.75, 0.5, 1).normalize();
const MARGIN = 1.08;

export function aroundOf(box: Box3): Around {
  const { center, radius } = box.getBoundingSphere(new Sphere());
  return { center, radius };
}

function cornersOf({ min, max }: Box3): Vector3[] {
  const xs = [min.x, max.x];
  const ys = [min.y, max.y];
  const zs = [min.z, max.z];
  return xs.flatMap((x) => ys.flatMap((y) => zs.map((z) => new Vector3(x, y, z))));
}

/** How far from the middle of `box` a camera looking along `FROM` stands to have every corner of it in its picture. */
function distanceFor(box: Box3, center: Vector3, camera: PerspectiveCamera): number {
  const { aspect } = camera;
  const up = Math.tan(MathUtils.degToRad(camera.getEffectiveFOV() / 2));
  const right = new Vector3().crossVectors(new Vector3(0, 1, 0), FROM).normalize();
  const above = new Vector3().crossVectors(FROM, right);
  const needed = cornersOf(box).map((corner) => {
    const from = corner.sub(center);
    const wide = Math.abs(from.dot(right)) / (up * aspect);
    const high = Math.abs(from.dot(above)) / up;
    return from.dot(FROM) + Math.max(wide, high);
  });
  return Math.max(...needed) * MARGIN;
}

/** The view that shows all of a model. */
export function wholeView(box: Box3, camera: PerspectiveCamera): ModelView {
  const around = aroundOf(box);
  const { center } = around;
  const position = center.clone().addScaledVector(FROM, distanceFor(box, center, camera));
  return { around, position, target: center.clone() };
}

/** Sizes and places so different that the view of one model would miss the other, or be inside it. */
const SIZE_MAX = 3;

/** Whether the view of another version shows this one too: then a change of its size or place is seen. */
export function isViewFor(view: ModelView, { center, radius }: Around): boolean {
  const ratio = radius / view.around.radius;
  const isAlike = ratio < SIZE_MAX && ratio > 1 / SIZE_MAX;
  return isAlike && center.distanceTo(view.around.center) < Math.max(radius, view.around.radius);
}
