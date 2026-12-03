// Git object ids (SHA-1 object format) and the verification of a forge's
// tree listing (design §2.3 step 6, §2.6).
//
// A listing (rows of mode, type, oid, path under one folder tree) is
// accepted only when every tree id recomputes — bottom-up, from its rows,
// with Git's canonical tree serialisation and sort order — to the listed
// oid, and the folder itself to `treeOid`. A forge bug, a truncated or
// reordered listing, or a name JSON cannot carry (not UTF-8) therefore fails
// verification; nothing is ever selected from an unverified listing.
// SHA-256 repositories are not supported in v1.
import { createHash, type Hash } from 'node:crypto';

export const SHA1_HEX = /^[0-9a-f]{40}$/;

export interface TreeRow {
  /** Folder-relative posix path exactly as listed. */
  path: string;
  /** Git mode as listed ('040000' or '40000' for trees). */
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  oid: string;
  /** Blob size when the forge reports it, else null. */
  size: number | null;
}

/** Git blob id of `bytes`. */
export function blobOid(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

/** Streaming blob hasher for a known size. */
export function blobHasher(size: number): Hash {
  return createHash('sha1').update(`blob ${size}\0`);
}

/** The mode Git writes into a tree object for a listed row (trees: "40000"). */
export function treeMode(row: Pick<TreeRow, 'mode' | 'type'>): string | null {
  if (row.type === 'tree') return row.mode === '040000' || row.mode === '40000' ? '40000' : null;
  if (row.type === 'commit') return row.mode === '160000' ? '160000' : null;
  // 100664: a legacy regular-file mode old repositories still contain (git fsck tolerates it); serialised as listed.
  return row.mode === '100644' || row.mode === '100755' || row.mode === '100664' || row.mode === '120000' ? row.mode : null;
}

interface Dir {
  children: Array<{ name: Buffer; key: Buffer; mode: string; oid: string; row: TreeRow }>;
}

const compareBytes = (a: Buffer, b: Buffer): number => Buffer.compare(a, b);

/**
 * Verifies a recursive listing of the folder tree `treeOid`. Returns null
 * when it is exact, else the reason (safe to show: no names).
 */
export function verifyListing(rows: readonly TreeRow[], treeOid: string): string | null {
  if (!SHA1_HEX.test(treeOid)) return 'the folder tree id is not a SHA-1 object id';
  const dirs = new Map<string, Dir>([['', { children: [] }]]);
  const seen = new Set<string>();
  for (const row of rows) {
    if (!SHA1_HEX.test(row.oid)) return 'a listed object id is not a SHA-1 object id';
    const mode = treeMode(row);
    if (mode === null) return 'a listed entry has an unknown mode/type';
    if (row.path === '' || row.path.startsWith('/') || row.path.endsWith('/') || row.path.split('/').some((s) => s === '' || s === '.' || s === '..')) return 'a listed path is not canonical';
    if (seen.has(row.path)) return 'a path is listed twice';
    seen.add(row.path);
    if (row.type === 'tree' && !dirs.has(row.path)) dirs.set(row.path, { children: [] });
  }
  for (const row of rows) {
    const slash = row.path.lastIndexOf('/');
    const parent = slash === -1 ? '' : row.path.slice(0, slash);
    const dir = dirs.get(parent);
    if (!dir) return 'an entry is listed without its parent tree';
    const name = Buffer.from(slash === -1 ? row.path : row.path.slice(slash + 1), 'utf8');
    const mode = treeMode(row) as string;
    dir.children.push({ name, key: row.type === 'tree' ? Buffer.concat([name, Buffer.from('/')]) : name, mode, oid: row.oid, row });
  }
  const computed = new Map<string, string>();
  // Deepest first, so every child tree is computed before its parent.
  const order = [...dirs.keys()].sort((a, b) => (b === '' ? -1 : a === '' ? 1 : b.split('/').length - a.split('/').length));
  for (const path of order) {
    const dir = dirs.get(path) as Dir;
    dir.children.sort((a, b) => compareBytes(a.key, b.key));
    const parts: Buffer[] = [];
    for (const c of dir.children) {
      if (c.row.type === 'tree') {
        const sub = computed.get(c.row.path);
        if (sub === undefined || sub !== c.oid) return 'a listed tree does not hash to its id (the listing is incomplete or altered)';
      }
      parts.push(Buffer.from(`${c.mode} `), c.name, Buffer.from([0]), Buffer.from(c.oid, 'hex'));
    }
    const body = Buffer.concat(parts);
    const id = createHash('sha1').update(`tree ${body.byteLength}\0`).update(body).digest('hex');
    computed.set(path, id);
  }
  return computed.get('') === treeOid ? null : 'the listing does not hash to the folder tree id';
}

/** Git tree id of the immediate entries of one tree (non-recursive rows: name only). */
export function treeIdOf(entries: ReadonlyArray<{ name: string; mode: string; type: TreeRow['type']; oid: string }>): string | null {
  const items: Array<{ key: Buffer; name: Buffer; mode: string; oid: string }> = [];
  for (const e of entries) {
    const mode = treeMode(e);
    if (mode === null || !SHA1_HEX.test(e.oid)) return null;
    const name = Buffer.from(e.name, 'utf8');
    items.push({ name, key: e.type === 'tree' ? Buffer.concat([name, Buffer.from('/')]) : name, mode, oid: e.oid });
  }
  items.sort((a, b) => compareBytes(a.key, b.key));
  const body = Buffer.concat(items.flatMap((i) => [Buffer.from(`${i.mode} `), i.name, Buffer.from([0]), Buffer.from(i.oid, 'hex')]));
  return createHash('sha1').update(`tree ${body.byteLength}\0`).update(body).digest('hex');
}

/** Git tree order of a recursive listing (as `git ls-tree -r -t`): paths compared as bytes, trees with a trailing '/'. */
export function gitOrder(a: Pick<TreeRow, 'path' | 'type'>, b: Pick<TreeRow, 'path' | 'type'>): number {
  return compareBytes(Buffer.from(a.type === 'tree' ? `${a.path}/` : a.path, 'utf8'), Buffer.from(b.type === 'tree' ? `${b.path}/` : b.path, 'utf8'));
}

export const LFS_PREFIX = 'version https://git-lfs.github.com/spec/';

/** A Git LFS pointer: a blob under 1024 bytes starting with the spec line prefix. */
export function isLfsPointer(bytes: Uint8Array): boolean {
  return bytes.byteLength < 1024 && Buffer.from(bytes.subarray(0, LFS_PREFIX.length)).toString('latin1') === LFS_PREFIX;
}
