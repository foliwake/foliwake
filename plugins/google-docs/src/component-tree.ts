// The fields of a component table (convert-table.ts) as a tree: dotted field names such as items.2.answer
// placed into maps and lists (put), then written as the YAML lines of the component fence (emitMap).
import type { Origin } from 'foliwake/plugin-api';

export type TreeNode =
  | { kind: 'leaf'; value: string; row: number; implicit: boolean }
  | MapNode
  | { kind: 'list'; items: Map<number, TreeNode>; row: number };

export interface MapNode {
  kind: 'map';
  entries: Map<string, TreeNode>;
  row: number;
}

/** One YAML line of the fence and the row (and field) it comes from. */
export interface YamlLine {
  text: string;
  row: number;
  field: string | null;
}

/** One component table being read: its field tree, how a problem is recorded, and where a row is. */
export interface TreeBuild {
  readonly root: MapNode;
  readonly fail: (at: Origin, message: string, fix: string) => void;
  readonly rowAt: (r: number, field: string | null) => Origin;
}

const INDEX_SEGMENT = /^[1-9][0-9]{0,3}$/;

/**
 * Places a value at its field path.
 * @param implicit an alt text taken from the image (an explicit row replaces it)
 */
export function put(
  build: TreeBuild,
  segments: string[],
  value: string,
  row: number,
  implicit: boolean,
  at: Origin,
): void {
  const { root, fail } = build;
  let node: TreeNode = root;
  for (const [s, segment] of segments.entries()) {
    const isLast = s === segments.length - 1;
    const isIndex = INDEX_SEGMENT.test(segment);
    if (node.kind === 'leaf') {
      const message = `"${segments.join('.')}" conflicts with the value of "${segments.slice(0, s).join('.')}".`;
      fail(at, message, 'Remove one of the two rows.');
      return;
    }
    if (isIndex !== (node.kind === 'list')) {
      const message =
        `"${segments.join('.')}" uses "${segments.slice(0, s).join('.')}" ` + 'both as a list and as a field group.';
      fail(at, message, 'Use numbers only for list positions.');
      return;
    }
    const container = (node.kind === 'list' ? node.items : node.entries) as Map<any, TreeNode>;
    const k = isIndex ? Number(segment) : segment;
    const existing = container.get(k);
    if (isLast) {
      if (existing && !(existing.kind === 'leaf' && (existing.implicit || implicit))) {
        const message = `The field "${segments.join('.')}" is given twice (rows ${existing.row + 1} and ${row + 1}).`;
        fail(at, message, 'Keep one row per field.');
        return;
      }
      if (existing && existing.kind === 'leaf' && implicit) return; // an explicit row already set it
      container.set(k, { kind: 'leaf', value, row, implicit });
      return;
    }
    if (!existing) {
      const created: TreeNode = INDEX_SEGMENT.test(segments[s + 1] ?? '')
        ? { kind: 'list', items: new Map(), row }
        : { kind: 'map', entries: new Map(), row };
      container.set(k, created);
      node = created;
    } else node = existing;
  }
}

/**
 * Writes `map` as YAML lines into `out`; false (with the problem recorded) when a list cannot be written.
 * @param prefix field path of this map
 */
export function emitMap(build: TreeBuild, map: MapNode, indent: string, out: YamlLine[], prefix: string): boolean {
  for (const [key, node] of map.entries) {
    const field = prefix ? `${prefix}.${key}` : key;
    if (node.kind === 'leaf')
      out.push({ text: `${indent}${key}: ${JSON.stringify(node.value)}`, row: node.row, field });
    else if (node.kind === 'map') {
      out.push({ text: `${indent}${key}:`, row: node.row, field });
      if (!emitMap(build, node, `${indent}  `, out, field)) return false;
    } else {
      out.push({ text: `${indent}${key}:`, row: node.row, field });
      if (!emitList(build, node, indent, out, field)) return false;
    }
  }
  return true;
}

/** Writes the items of a list node, in position order (1, 2, 3 … without gaps). */
function emitList(
  build: TreeBuild,
  node: Extract<TreeNode, { kind: 'list' }>,
  indent: string,
  out: YamlLine[],
  field: string,
): boolean {
  const { fail, rowAt } = build;
  const positions = [...node.items.keys()].sort((a, b) => a - b);
  for (const [n, position] of positions.entries()) {
    if (position !== n + 1) {
      const message = `The list "${field}" has position ${position} but no position ${n + 1}.`;
      fail(rowAt(node.row, field), message, `Number the rows of "${field}" 1, 2, 3 … without gaps.`);
      return false;
    }
    const item = node.items.get(position) as TreeNode;
    const itemField = `${field}.${position}`;
    if (item.kind === 'leaf') {
      out.push({ text: `${indent}  - ${JSON.stringify(item.value)}`, row: item.row, field: itemField });
    } else if (item.kind === 'map') {
      const start = out.length;
      if (!emitMap(build, item, `${indent}    `, out, itemField)) return false;
      const firstLine = out[start];
      if (firstLine) firstLine.text = `${indent}  - ${firstLine.text.slice(indent.length + 4)}`;
    } else {
      const message = `"${itemField}" nests a list directly in a list, which is not supported.`;
      fail(rowAt(item.row, itemField), message, 'Give the list items named fields, for example items.1.title.');
      return false;
    }
  }
  return true;
}
