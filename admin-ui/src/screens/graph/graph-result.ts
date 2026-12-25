// What was read for one address of the storage graph. A result is shown only under the address it was asked for: a
// graph of the live version never stands under the controls of the preview, however long the next answer takes.
// Pure: test/admin-ui/drawn-graph.test.js runs it in node.
import type { StorageGraph } from '../../api/storage-graph-types';

export interface GraphResult {
  /** The address: the site and its graph route. */
  key: string;
  graph: StorageGraph | null;
  loading: boolean;
  error: Error | null;
}

/** A read of `key` that goes on; `graph`: what the same address showed before. */
export const reading = (key: string, graph: StorageGraph | null): GraphResult => ({
  key,
  graph,
  loading: true,
  error: null,
});

/** The result as the screen of `key` may show it: one of another address is as good as none. */
export const resultFor = (result: GraphResult, key: string): GraphResult =>
  result.key === key ? result : reading(key, null);
