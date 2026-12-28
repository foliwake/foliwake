// The parts of a description that say where the numbers of a model are: views of its bytes, and lists of numbers in
// them. How much they unpack to is counted here, before anything is unpacked.
import { MESHOPT } from './extensions';
import { type Fields, extensionOf, fieldsOf, only, rowAt, rowsOf, wholeOf } from './fields';
import { MODEL_LIMITS } from './limits';
import { unpackedSize } from './packed-shape';
import { ModelProblem, damaged } from './problem';

const COMPONENT_BYTES: ReadonlyMap<unknown, number> = new Map([
  [5120, 1],
  [5121, 1],
  [5122, 2],
  [5123, 2],
  [5125, 4],
  [5126, 4],
]);

const COMPONENTS: ReadonlyMap<unknown, number> = new Map([
  ['SCALAR', 1],
  ['VEC2', 2],
  ['VEC3', 3],
  ['VEC4', 4],
  ['MAT2', 4],
  ['MAT3', 9],
  ['MAT4', 16],
]);

/** A row for the new description, and the bytes it takes unpacked. */
interface Counted {
  row: Fields;
  bytes: number;
}

/** Checks that a part of the bytes is there. Only the first buffer has bytes: another one stands for packed ones. */
function refuseOutside(part: Fields, available: number): void {
  const end = wholeOf(part.byteOffset, 0) + wholeOf(part.byteLength);
  if (wholeOf(part.buffer) !== 0 || end > available) throw damaged();
}

function packedView(view: Fields, packed: Fields, available: number): Counted {
  refuseOutside(packed, available);
  const { mode, filter } = packed;
  const stride = wholeOf(packed.byteStride);
  const bytes = unpackedSize({ count: wholeOf(packed.count), stride, mode, filter });
  const isAsDeclared = wholeOf(view.byteLength) === bytes && wholeOf(view.byteStride, stride) === stride;
  if (!isAsDeclared) throw damaged();
  const names = ['buffer', 'byteOffset', 'byteLength', 'byteStride', 'count', 'mode', 'filter'];
  const extensions = { [MESHOPT]: only(packed, names) };
  return { row: { ...only(view, ['byteStride']), buffer: 0, byteLength: bytes, extensions }, bytes };
}

function viewOf(view: Fields, available: number): Counted {
  const packed = extensionOf(view, MESHOPT);
  if (packed !== null) return packedView(view, packed, available);
  refuseOutside(view, available);
  const row = only(view, ['buffer', 'byteOffset', 'byteLength', 'byteStride']);
  return { row, bytes: wholeOf(view.byteLength) };
}

/** three.js writes the whole view of a sparse list out anew, more than the list says it has. */
function refuseSparse(accessor: Fields): void {
  if (accessor.sparse === undefined) return;
  throw new ModelProblem('Some of its numbers are written as changes to others, which this page does not read.');
}

function listOf(accessor: Fields): Counted {
  refuseSparse(accessor);
  const component = COMPONENT_BYTES.get(accessor.componentType);
  const components = COMPONENTS.get(accessor.type);
  if (component === undefined || components === undefined) throw damaged();
  const names = ['bufferView', 'byteOffset', 'componentType', 'normalized', 'count', 'type', 'min', 'max'];
  return { row: only(accessor, names), bytes: wholeOf(accessor.count) * component * components };
}

export interface GeometryData {
  bufferViews: Fields[];
  accessors: Fields[];
}

export function geometryData(description: Fields, binary: Uint8Array): GeometryData {
  const views = rowsOf(description.bufferViews).map((view) => viewOf(view, binary.length));
  const lists = rowsOf(description.accessors).map(listOf);
  const bytes = [...views, ...lists].reduce((sum, each) => sum + each.bytes, 0);
  if (bytes > MODEL_LIMITS.unpackedBytes) {
    throw new ModelProblem('It unpacks to more than this page can hold. Download it to look at it in another program.');
  }
  return { bufferViews: views.map(({ row }) => row), accessors: lists.map(({ row }) => row) };
}

/** How many numbers, points or matrices the list at `place` has. */
export const countAt = (accessors: readonly Fields[], place: unknown): number =>
  wholeOf(fieldsOf(rowAt(accessors, place)).count);
