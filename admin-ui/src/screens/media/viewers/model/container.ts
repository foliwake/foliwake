// The frame of a GLB file: a header, a description in JSON, and the bytes the description speaks of.
import { MODEL_LIMITS } from './limits';
import { DAMAGED, ModelProblem, damaged } from './problem';

const MAGIC = 0x46546c67; // "glTF"
const JSON_CHUNK = 0x4e4f534a;
const BINARY_CHUNK = 0x004e4942;
const HEADER = 12;
const CHUNK_HEADER = 8;
const SPACE = 0x20;

export interface GlbParts {
  description: unknown;
  binary: Uint8Array;
}

interface Chunk {
  type: number;
  bytes: Uint8Array;
}

/** The size the file states: what comes after it is not looked at. */
function statedEnd(view: DataView): number {
  if (view.byteLength < HEADER || view.getUint32(0, true) !== MAGIC) throw damaged();
  if (view.getUint32(4, true) !== 2) throw new ModelProblem('It is a GLB of another version than 2.');
  const stated = view.getUint32(8, true);
  if (stated > view.byteLength) throw new ModelProblem('The file is not complete: it is smaller than it says.');
  return stated;
}

function chunksOf(file: Uint8Array): Chunk[] {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const end = statedEnd(view);
  const chunks: Chunk[] = [];
  let at = HEADER;
  // The first two are all the format has a meaning for.
  while (at + CHUNK_HEADER <= end && chunks.length < 2) {
    const from = at + CHUNK_HEADER;
    const to = from + view.getUint32(at, true);
    if (to > end) throw damaged();
    chunks.push({ type: view.getUint32(at + 4, true), bytes: file.subarray(from, to) });
    at = to;
  }
  return chunks;
}

function descriptionOf(bytes: Uint8Array): unknown {
  if (bytes.length > MODEL_LIMITS.jsonBytes) throw new ModelProblem('Its description is too long to be read here.');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (cause) {
    throw new ModelProblem(DAMAGED, { cause });
  }
}

export function partsOf(file: Uint8Array): GlbParts {
  const [first, second] = chunksOf(file);
  if (first?.type !== JSON_CHUNK) throw damaged();
  const binary = second?.type === BINARY_CHUNK ? second.bytes : new Uint8Array();
  return { description: descriptionOf(first.bytes), binary };
}

const padded = (length: number): number => Math.ceil(length / 4) * 4;

/** A new file of a description and its bytes. */
export function glbOf(description: object, binary: Uint8Array): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify(description));
  const jsonSize = padded(json.length);
  const binarySize = padded(binary.length);
  const file = new Uint8Array(HEADER + 2 * CHUNK_HEADER + jsonSize + binarySize);
  const view = new DataView(file.buffer);
  const jsonFrom = HEADER + CHUNK_HEADER;
  const binaryFrom = jsonFrom + jsonSize + CHUNK_HEADER;
  [MAGIC, 2, file.length, jsonSize, JSON_CHUNK].forEach((word, i) => view.setUint32(i * 4, word, true));
  file.fill(SPACE, jsonFrom, jsonFrom + jsonSize);
  file.set(json, jsonFrom);
  view.setUint32(jsonFrom + jsonSize, binarySize, true);
  view.setUint32(jsonFrom + jsonSize + 4, BINARY_CHUNK, true);
  file.set(binary, binaryFrom);
  return file.buffer;
}
