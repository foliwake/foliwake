import {
  parseRedirectObject,
  PREFIX_SCHEMA,
  redirectKey,
  validRedirectManifest,
} from '@foliwake/release-formats/redirect-object';
import type { KeyPrefix } from '../publish/records.js';
import type { Store } from '../store/types.js';
import { graphEdge, objectNode } from './graph-model.js';
import { redirectTarget } from './keys.js';
import type { GraphSink } from './sink.js';
import { InspectStop } from './stop.js';

type Records = Pick<Store, 'get'>;

// Only the directory needs a record read. Part bodies and all addresses stay out of the graph.
export async function redirectObjects(records: Records, prefix: KeyPrefix, manifest: unknown) {
  const objects = new Map<string, number>();
  if (manifest === undefined) return { objects, whole: true };
  if (!validRedirectManifest(manifest)) return { objects, whole: false };
  const key = redirectKey(manifest.digest, prefix);
  objects.set(key, manifest.bytes);
  if (manifest.format !== PREFIX_SCHEMA) return { objects, whole: true };
  try {
    const result = await records.get(key);
    const root = result.status === 'ok' && parseRedirectObject(result.body, manifest);
    if (!root) return { objects, whole: false };
    for (const part of root.parts.values()) objects.set(redirectKey(part.digest, prefix), part.bytes);
    return { objects, whole: true };
  } catch (error) {
    if (error instanceof InspectStop) throw error;
    return { objects, whole: false };
  }
}

export async function drawRedirects(records: Records, prefix: KeyPrefix, manifest: unknown, sink: GraphSink) {
  const { objects, whole } = await redirectObjects(records, prefix, manifest);
  let root: string | undefined;
  for (const [key, expectedSize] of objects) {
    const label = root ? 'Redirect part' : 'Redirect table';
    const node = objectNode(redirectTarget(key), root ? 3 : 2, { label, expectedSize });
    if (!whole) node.problems.add('RECORD_INVALID');
    if (!(await sink.node(node))) return false;
    if (root && !(await sink.edge(graphEdge(root, node.id, 'lists')))) return false;
    root ??= node.id;
  }
  return whole;
}
