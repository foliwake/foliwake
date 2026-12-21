// The diff of two collection versions (docs/contracts/structured-content.md §4.7): two keyed versions are compared
// through their sorted indexes in one pass, added, removed and changed; their `listing` digests tell a reorder. Two
// keyless versions are equal or not. Pure: it reads records and indexes, never rows.
import { digestOf } from './records.js';

/** One row of a version's index: scope, key, entity digest (§4.4), sorted by scope then key. */
export type IndexRow = readonly [scope: string, key: string, digest: string];

/** An entity of a diff: its scope and key. Reports name it by `entityHash`, never by its key (P7). */
export interface EntityId {
  scope: string;
  key: string;
}

/** What a version is to the diff: its record's digests and, when keyed, its index. */
export interface DiffSide {
  /** `collection`: the collection the version is of, when the record is at hand. */
  record: { rules: string; keyed: boolean; listing: string; count: number; collection?: string };
  index: readonly IndexRow[] | null;
}

export interface VersionDiff {
  /** Equal rows in equal order under equal rules. */
  equal: boolean;
  /** The rules differ: every entity may show differently. */
  rules: boolean;
  /** Both versions keyed: added, removed and changed are known; otherwise they are empty. */
  keyed: boolean;
  added: EntityId[];
  removed: EntityId[];
  changed: EntityId[];
  /** Keyed: the same entities in another order. */
  reordered: boolean;
}

/** UTF-16 code unit order of scope then key: the order of the index (§4.4). */
function compareRows(a: IndexRow, b: IndexRow): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}

const idOf = (row: IndexRow): EntityId => ({ scope: row[0], key: row[1] });

/** Added, removed and changed entities of two sorted indexes, in one pass. */
export function diffIndexes(before: readonly IndexRow[], after: readonly IndexRow[]) {
  const added: EntityId[] = [];
  const removed: EntityId[] = [];
  const changed: EntityId[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    const order = i === before.length ? 1 : j === after.length ? -1 : compareRows(before[i]!, after[j]!);
    if (order < 0) removed.push(idOf(before[i++]!));
    else if (order > 0) added.push(idOf(after[j++]!));
    else {
      if (before[i]![2] !== after[j]![2]) changed.push(idOf(after[j]!));
      i++;
      j++;
    }
  }
  return { added, removed, changed };
}

/** The diff of two versions of one collection. */
export function diffVersions(before: DiffSide, after: DiffSide): VersionDiff {
  const rules = before.record.rules !== after.record.rules;
  const sameListing = before.record.listing === after.record.listing;
  const keyed = before.index !== null && after.index !== null;
  const entities = keyed ? diffIndexes(before.index!, after.index!) : { added: [], removed: [], changed: [] };
  const sameEntities = entities.added.length + entities.removed.length + entities.changed.length === 0;
  const reordered = keyed && !sameListing && sameEntities;
  const equal = !rules && sameListing && before.record.keyed === after.record.keyed;
  return { equal, rules, keyed, ...entities, reordered };
}

/** How a report names an entity (P7): `#` and 12 hex of the digest of its scope and key, never the key itself. */
export function entityHash({ scope, key }: EntityId): string {
  return `#${digestOf([scope, key]).slice('sha256:'.length, 'sha256:'.length + 12)}`;
}
