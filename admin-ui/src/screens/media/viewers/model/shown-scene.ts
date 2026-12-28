// The scene of a model that is shown: its nodes are a tree, and how much is drawn for it is counted.
import { type Fields, fieldsOf, only, placesOf, rowAt, rowsOf, wholeOf } from './fields';
import { countAt } from './geometry-data';
import { MODEL_LIMITS } from './limits';
import { ModelProblem, damaged } from './problem';

const tooMuch = () =>
  new ModelProblem('It has more parts or triangles than this page can draw. Download it to look at it elsewhere.');

/** The nodes that are in another one; one that is in two, or in itself, is in no tree. */
function insideOthers(nodes: readonly Fields[]): Set<number> {
  const inside = new Set<number>();
  for (const child of nodes.flatMap((node) => placesOf(node.children))) {
    if (inside.has(child) || child >= nodes.length) throw damaged();
    inside.add(child);
  }
  return inside;
}

/** The nodes the scene begins with. A file without a scene shows all it has. */
function rootsOf(description: Fields, nodes: readonly Fields[]): number[] {
  const inside = insideOthers(nodes);
  const scenes = rowsOf(description.scenes);
  if (scenes.length === 0) return [...nodes.keys()].filter((place) => !inside.has(place));
  const roots = placesOf(rowAt(scenes, description.scene ?? 0).nodes);
  const isTree = new Set(roots).size === roots.length && roots.every((place) => !inside.has(place));
  if (!isTree) throw damaged();
  return roots;
}

/** Every node of the tree, level by level. */
function nodesBelow(roots: readonly number[], nodes: readonly Fields[]): Fields[] {
  const all: Fields[] = [];
  let level = roots.map((place) => rowAt(nodes, place));
  for (let depth = 0; level.length > 0; depth += 1) {
    all.push(...level);
    if (depth > MODEL_LIMITS.depth) throw tooMuch();
    level = level.flatMap((node) => placesOf(node.children)).map((place) => rowAt(nodes, place));
  }
  return all;
}

interface Drawn {
  parts: number;
  corners: number;
  /** Corners of the lists its triangles take theirs from: each one is moved by the bones to measure the model. */
  points: number;
}

/**
 * The last way to draw that three.js takes as it is. The two after it, a strip and a fan of triangles, it writes out
 * anew into three times as many corners; no usual exporter makes them.
 */
const TRIANGLES = 4;

function refuseStrips(primitives: readonly Fields[]): void {
  if (primitives.some(({ mode }) => wholeOf(mode, TRIANGLES) > TRIANGLES)) {
    throw new ModelProblem('Its triangles are written as strips or fans, which this page does not read.');
  }
}

/** How many points a part has: every list of what they are like (place, direction, bones) is as long, by the format. */
function pointsOf({ attributes }: Fields, accessors: readonly Fields[]): number {
  const lists = fieldsOf(attributes);
  const points = countAt(accessors, lists.POSITION);
  if (Object.values(lists).some((list) => countAt(accessors, list) !== points)) throw damaged();
  return points;
}

const sumOf = (numbers: readonly number[]): number => numbers.reduce((sum, each) => sum + each, 0);

function drawnOf(mesh: Fields, accessors: readonly Fields[]): Drawn {
  const primitives = rowsOf(mesh.primitives);
  refuseStrips(primitives);
  const points = primitives.map((primitive) => pointsOf(primitive, accessors));
  const corners = primitives.map(({ indices }, i) =>
    indices === undefined ? points[i]! : countAt(accessors, indices),
  );
  return { parts: primitives.length, corners: sumOf(corners), points: sumOf(points) };
}

function refuseTooMuch(shown: readonly Fields[], meshes: readonly Fields[], accessors: readonly Fields[]): void {
  const drawnByMesh = meshes.map((mesh) => drawnOf(mesh, accessors));
  let parts = 0;
  let corners = 0;
  for (const node of shown) {
    if (node.mesh === undefined) continue;
    const drawn = rowAt(drawnByMesh, node.mesh);
    parts += drawn.parts;
    corners += node.skin === undefined ? drawn.corners : Math.max(drawn.corners, drawn.points);
  }
  if (parts === 0) throw new ModelProblem('There is nothing to look at in it: it has no mesh.');
  if (parts > MODEL_LIMITS.parts || corners > MODEL_LIMITS.corners) throw tooMuch();
}

function checkedSkins(description: Fields, accessors: readonly Fields[]): Fields[] {
  const skins = rowsOf(description.skins).map((skin) => only(skin, ['joints', 'inverseBindMatrices']));
  const joints = sumOf(skins.map((skin) => placesOf(skin.joints).length));
  if (joints > MODEL_LIMITS.joints) throw tooMuch();
  for (const { joints: bones, inverseBindMatrices } of skins) {
    const isShort =
      inverseBindMatrices !== undefined && countAt(accessors, inverseBindMatrices) < placesOf(bones).length;
    if (isShort) throw damaged();
  }
  return skins;
}

const PLACING = ['children', 'mesh', 'skin', 'matrix', 'translation', 'rotation', 'scale'];

/** Its shape at rest: other shapes a mesh can take are left out, and what moves it is not in the new description. */
const meshAtRest = (mesh: Fields): Fields => ({
  primitives: rowsOf(mesh.primitives).map((each) => only(each, ['attributes', 'indices', 'material', 'mode'])),
});

/** The one scene for the new description, with the nodes, meshes and skins of the file. */
export function checkedScene(description: Fields, accessors: readonly Fields[]): Fields {
  const nodes = rowsOf(description.nodes);
  if (nodes.length > MODEL_LIMITS.nodes) throw tooMuch();
  const meshes = rowsOf(description.meshes);
  const roots = rootsOf(description, nodes);
  refuseTooMuch(nodesBelow(roots, nodes), meshes, accessors);
  return {
    scene: 0,
    scenes: [{ nodes: roots }],
    nodes: nodes.map((node) => only(node, PLACING)),
    meshes: meshes.map(meshAtRest),
    skins: checkedSkins(description, accessors),
  };
}
