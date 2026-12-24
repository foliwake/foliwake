// The root, `catalog/v1/epoch.json`, and genesis (docs/contracts/media-catalog.md §2.2): their grammar, how a root is
// classified (supported, unsupported or damaged), the consistency rules every supported root keeps, and how a newly
// read root is judged against the last root this process accepted. Every function takes the parsed record; the bytes
// were checked to be canonical JSON by the classifier (stored.ts).
import type { Digest } from '../../shared/canonical.js';
import { digestOf, isDigest, isEpochId, isObject, isString, sameKeys, shown } from '../rules/values.js';
import { MAX_GENERATION, MAX_SEQ } from './keys.js';
import type { CatalogScope, EntryRef, GenesisRecord, RootRecord } from './types.js';

export const ROOT_SCHEMA = 'catalog-epoch/2';
export const GENESIS_SCHEMA = 'catalog-genesis/1';

const ROOT_KEYS = ['admin', 'epoch', 'generation', 'opening', 'previous', 'schema', 'scope', 'state', 'tip'];
const GENESIS_KEYS = ['epoch', 'opening', 'schema', 'scope'];

/** What a root record is to this reader: one it reads and writes, one of a format or state it does not, or damage. */
export type RootClass =
  | { kind: 'supported'; root: RootRecord }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'damaged'; reason: string };

const damaged = (reason: string): RootClass => ({ kind: 'damaged', reason });
const unsupported = (reason: string): RootClass => ({ kind: 'unsupported', reason });

const sameScope = (a: unknown, b: CatalogScope): boolean => digestOf(a, 'a scope') === digestOf(b, 'the scope');

const isSeqOfJournal = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_SEQ;

const isGeneration = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_GENERATION;

function isEntryRef(value: unknown): value is EntryRef {
  return sameKeys(value, ['entry', 'seq']) && isSeqOfJournal(value.seq) && isDigest(value.entry);
}

/**
 * The version a `catalog-epoch/<n>` schema names, as its decimal digits (no leading zero, any length: it is never
 * converted to a number), or null for any other text.
 */
function epochSchemaVersion(schema: string): string | null {
  const match = /^catalog-epoch\/([1-9][0-9]*)$/.exec(schema);
  return match ? match[1]! : null;
}

/** The fields of a `catalog-epoch/2` record (rule 4), whatever its state; a reason when one breaks the grammar. */
function grammarProblem(record: Record<string, unknown>, scope: CatalogScope): string | null {
  if (!sameKeys(record, ROOT_KEYS)) return 'other fields than those of catalog-epoch/2';
  if (!isObject(record.scope) || !sameScope(record.scope, scope)) return 'another scope';
  if (!isEpochId(record.epoch)) return `bad epoch ${shown(record.epoch)}`;
  if (record.previous !== null && !isEpochId(record.previous)) return `bad previous ${shown(record.previous)}`;
  if (!isEntryRef(record.opening) || !isEntryRef(record.tip)) return 'opening or tip is not {seq, entry}';
  if ((record.previous === null) !== (record.opening.seq === 1)) return 'previous is null exactly at opening 1';
  if (record.opening.seq > record.tip.seq) return 'the tip is before the opening';
  if (!isGeneration(record.generation)) return `bad generation ${shown(record.generation)}`;
  if (!isString(record.state)) return 'state is not a text';
  if (record.admin !== null && !isObject(record.admin)) return 'admin is neither null nor an object';
  return null;
}

/** Classifies a root record by the rules of contract §2.2, in their order; the first that holds decides. */
export function classifyRoot(record: unknown, scope: CatalogScope): RootClass {
  if (!isObject(record) || !isString(record.schema)) return damaged('not a record with a schema');
  const version = epochSchemaVersion(record.schema);
  if (version !== null && version !== '2') return unsupported(`schema ${record.schema}`);
  if (record.schema !== ROOT_SCHEMA) return damaged(`unknown schema ${shown(record.schema)}`);
  const problem = grammarProblem(record, scope);
  if (problem !== null) return damaged(problem);
  if (record.state === 'active') {
    if (record.admin !== null) return damaged('an active root has administrative data');
    return { kind: 'supported', root: record as unknown as RootRecord };
  }
  if (record.admin !== null) return unsupported(`state ${shown(record.state)}`);
  return damaged(`state ${shown(record.state)} without administrative data`);
}

/**
 * The consistency rules of a supported root that its own fields prove (contract §2.2): a tip at the opening names
 * the opening; every commit of the epoch added one to the generation; a first-epoch root has at least one
 * generation per entry. Null when they hold; the rule about the opening entry needs the chain (walk.ts).
 */
export function rootInconsistency(root: RootRecord): string | null {
  if (root.tip.seq === root.opening.seq && root.tip.entry !== root.opening.entry) {
    return 'the tip is at the opening but names another entry';
  }
  if (root.generation < root.tip.seq - root.opening.seq + 1) return 'fewer generations than commits of its epoch';
  if (root.previous === null && root.generation < root.tip.seq) return 'fewer generations than entries';
  return null;
}

/** How a newly read root `next` relates to the root `seen` this process accepted before, in the same store. */
export type Lineage = { kind: 'ok' } | { kind: 'changed' } | { kind: 'broken'; reason: string };

/**
 * The warm validator (contract §5): the same epoch, scope, previous epoch, opening and state; the generation moved
 * by exactly as many as the tip; an equal generation means identical bytes. Another epoch is a change of root.
 */
export function lineageOf(seen: { root: RootRecord; bytes: Buffer }, next: { root: RootRecord; bytes: Buffer }) {
  const [o, n] = [seen.root, next.root];
  if (n.epoch !== o.epoch) return { kind: 'changed' } satisfies Lineage;
  const same = (a: unknown, b: unknown) => digestOf(a, 'a root field') === digestOf(b, 'a root field');
  if (!same(n.scope, o.scope) || n.previous !== o.previous || !same(n.opening, o.opening) || n.state !== o.state) {
    return { kind: 'broken', reason: 'the root changed what a commit never changes' } satisfies Lineage;
  }
  const moved = n.generation - o.generation;
  if (moved !== n.tip.seq - o.tip.seq || moved < 0) {
    return { kind: 'broken', reason: `the root went from ${describe(o)} to ${describe(n)}` } satisfies Lineage;
  }
  if (moved === 0 && !next.bytes.equals(seen.bytes)) {
    return { kind: 'broken', reason: 'two roots of one generation differ' } satisfies Lineage;
  }
  return { kind: 'ok' } satisfies Lineage;
}

const describe = (root: RootRecord): string => `generation ${root.generation} at tip ${root.tip.seq}`;

/** The founding root of a journal whose entry 1 has the digest `opening`: a pure function of genesis. */
export function foundingRoot(genesis: GenesisRecord): RootRecord {
  const ref = { seq: 1, entry: genesis.opening };
  return {
    schema: ROOT_SCHEMA,
    scope: genesis.scope,
    epoch: genesis.epoch,
    previous: null,
    opening: ref,
    generation: 1,
    state: 'active',
    tip: { ...ref },
    admin: null,
  };
}

/** The root a commit of the entry `entry` at `tip + 1` writes over `root`. */
export function nextRoot(root: RootRecord, entry: Digest): RootRecord {
  return { ...root, generation: root.generation + 1, tip: { seq: root.tip.seq + 1, entry } };
}

/** Genesis, checked: exactly its four fields, of this scope (contract §2.2); a reason when it is not. */
export function genesisProblem(record: unknown, scope: CatalogScope): string | null {
  if (!sameKeys(record, GENESIS_KEYS)) return 'other fields than those of catalog-genesis/1';
  if (record.schema !== GENESIS_SCHEMA) return `unknown schema ${shown(record.schema)}`;
  if (!isObject(record.scope) || !sameScope(record.scope, scope)) return 'another scope';
  if (!isEpochId(record.epoch)) return `bad epoch ${shown(record.epoch)}`;
  if (!isDigest(record.opening)) return `bad opening ${shown(record.opening)}`;
  return null;
}
