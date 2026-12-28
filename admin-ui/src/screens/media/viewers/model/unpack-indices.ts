// The corners of triangles as EXT_meshopt_compression packs them (its modes TRIANGLES and INDICES). A triangle mostly
// shares an edge with one of the last ones, so it is told by which edge that is and by its third corner.
// https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Vendor/EXT_meshopt_compression/README.md
import { PackedBytes, unzigzag } from './packed-bytes';
import { damaged } from './problem';

const TRIANGLES_HEADER = 0xe1;
const SEQUENCE_HEADER = 0xd1;
/** The most frequent pairs of codes stand once, at the end. */
const PAIRS = 16;
const SEQUENCE_TAIL = 4;

export type Corners = Uint16Array | Uint32Array;

/** The last 16 values put in it. */
class Recent {
  readonly #values = new Uint32Array(16);
  #at = 0;

  put(value: number): void {
    this.#values[this.#at] = value;
    this.#at = (this.#at + 1) & 15;
  }

  /** 0 is the last one. */
  get(back: number): number {
    return this.#values[(this.#at - 1 - back) & 15]!;
  }
}

class TriangleReader {
  readonly #data: PackedBytes;
  readonly #pairs: Uint8Array;
  readonly #edgeStarts = new Recent();
  readonly #edgeEnds = new Recent();
  readonly #corners = new Recent();
  /** The first corner that no triangle had yet. */
  #fresh = 0;
  /** The last corner that was told by its number. */
  #told = 0;

  constructor(data: PackedBytes, pairs: Uint8Array) {
    this.#data = data;
    this.#pairs = pairs;
  }

  #putEdge(start: number, end: number): void {
    this.#edgeStarts.put(start);
    this.#edgeEnds.put(end);
  }

  #new(corner: number): number {
    this.#corners.put(corner);
    return corner;
  }

  #nextFresh(): number {
    const corner = this.#fresh;
    this.#fresh += 1;
    return corner;
  }

  /** A corner by its distance from the last one that was told so. */
  #toldBy(distance: number): number {
    this.#told = (this.#told + distance) >>> 0;
    return this.#told;
  }

  #byNumber(): number {
    return this.#toldBy(unzigzag(this.#data.nextNumber()));
  }

  /** The third corner of a triangle on an edge. */
  #third(code: number): number {
    if (code === 0) return this.#new(this.#nextFresh());
    if (code < 13) return this.#corners.get(code);
    if (code === 13) return this.#new(this.#toldBy(-1));
    if (code === 14) return this.#new(this.#toldBy(1));
    return this.#new(this.#byNumber());
  }

  #onEdge(edge: number, code: number): [number, number, number] {
    const a = this.#edgeStarts.get(edge);
    const b = this.#edgeEnds.get(edge);
    const c = this.#third(code);
    this.#putEdge(c, b);
    this.#putEdge(a, c);
    return [a, b, c];
  }

  /** The second or third corner of a triangle on no edge, without putting it among the last ones. */
  #other(code: number, isByNumber: boolean): number {
    if (code === 0) return this.#nextFresh();
    if (code === 15 && isByNumber) return this.#byNumber();
    return this.#corners.get(code - 1);
  }

  #alone(code: number): [number, number, number] {
    const isPair = code < 14;
    const pair = isPair ? this.#pairs[code]! : this.#data.next();
    if (!isPair && pair === 0) this.#fresh = 0;
    const second = pair >>> 4;
    const third = pair & 15;
    const a = code === 15 ? this.#byNumber() : this.#nextFresh();
    const b = this.#other(second, !isPair);
    const c = this.#other(third, !isPair);
    const isNew = (each: number) => each === 0 || (each === 15 && !isPair);
    this.#new(a);
    if (isNew(second)) this.#new(b);
    if (isNew(third)) this.#new(c);
    this.#putEdge(b, a);
    this.#putEdge(c, b);
    this.#putEdge(a, c);
    return [a, b, c];
  }

  next(code: number): [number, number, number] {
    const edge = code >>> 4;
    return edge < 15 ? this.#onEdge(edge, code & 15) : this.#alone(code & 15);
  }
}

export function unpackTriangles(target: Corners, bytes: Uint8Array): void {
  if (bytes[0] !== TRIANGLES_HEADER || target.length % 3 !== 0) throw damaged();
  const triangles = target.length / 3;
  const end = bytes.length - PAIRS;
  const codes = new PackedBytes(bytes, 1, end).take(triangles);
  const data = new PackedBytes(bytes, 1 + triangles, end);
  const reader = new TriangleReader(data, bytes.subarray(end));
  codes.forEach((code, i) => target.set(reader.next(code), i * 3));
  data.expectEnd();
}

/** Corners in a row, each by its distance from one of the last two. */
export function unpackSequence(target: Corners, bytes: Uint8Array): void {
  if (bytes[0] !== SEQUENCE_HEADER) throw damaged();
  const data = new PackedBytes(bytes, 1, bytes.length - SEQUENCE_TAIL);
  const last = new Uint32Array(2);
  for (let i = 0; i < target.length; i += 1) {
    const number = data.nextNumber();
    const which = number & 1;
    last[which] = last[which]! + unzigzag(number >>> 1);
    target[i] = last[which]!;
  }
  data.expectEnd();
}
