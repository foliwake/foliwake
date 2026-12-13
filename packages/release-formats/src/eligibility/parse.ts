// The strict parser of format 1. A piece is used only if every rule of its kind holds; anything
// else is a damaged index (or an unknown format) and the reader falls back to the walk. Never a partial value.
import { canonicalBytes, sha256Hex } from '@foliwake/versioned-repository/canonical';

import {
  CHANNEL_SETS,
  ELIGIBILITY_LIMITS,
  HEAD_SCHEMA,
  ROOT_SCHEMA,
  SHARD_SCHEMA,
  SITE_RELEASE_PATTERN,
  UNINDEXED_REASONS,
  type Channel,
  type Digest,
  type EligibilityField,
  type EligibilityHeadRecord,
  type EligibilityRoot,
  type EligibilitySetEntry,
  type EligibilityShard,
  type SetName,
  isChannel,
  isDigest,
  isMemberOf,
  isSetOfChannel,
  isValidBits,
  isValidEpoch,
  shardNumber,
} from './format.js';

/** Why a piece was refused. `unknown_format` is a schema or set name this build does not know. */
export type ParseFailureCode =
  'oversize' | 'digest_mismatch' | 'not_canonical' | 'unknown_format' | 'malformed' | 'wrong_context';

export type Parsed<T> = { ok: true; value: T } | { ok: false; code: ParseFailureCode; message: string };

const KNOWN_SCHEMAS: readonly unknown[] = [ROOT_SCHEMA, SHARD_SCHEMA, HEAD_SCHEMA];
const SET_NAMES: readonly unknown[] = ['code', 'media', 'preview/media'];

const isSetName = (value: unknown): value is SetName => SET_NAMES.includes(value);

const fail = (code: ParseFailureCode, message: string): Parsed<never> => ({ ok: false, code, message });

type JsonObject = Record<string, unknown>;

const isPlainObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasExactKeys = (value: JsonObject, keys: readonly string[]): boolean => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

/** The intrinsic length of a byte array: an own or shadowed `length` property is not consulted. */
const TYPED_ARRAY_BYTE_LENGTH = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object,
  'byteLength',
)!.get!;

function byteLengthOf(bytes: Uint8Array): number {
  return TYPED_ARRAY_BYTE_LENGTH.call(bytes) as number;
}

/** One copy of the bytes, taken through the intrinsic `slice`: hashed, decoded and compared as the same bytes. */
function snapshotBytes(bytes: Uint8Array): Buffer {
  const copy = Uint8Array.prototype.slice.call(bytes) as Uint8Array;
  return Buffer.from(copy.buffer, 0, copy.byteLength);
}

/**
 * The common steps of a standalone object, in this order: size within its ceiling (before anything is
 * decoded), the digest asked for, JSON, canonical bytes (which also refuses duplicate keys, spacing and
 * non-integer numbers), a plain object, then a schema this build knows and the one expected.
 */
function decodeStandalone(bytes: Uint8Array, maxBytes: number, schema: string, digest: string | null) {
  const size = byteLengthOf(bytes);
  if (size > maxBytes) return fail('oversize', `${size} bytes, ceiling ${maxBytes}`);
  const view = snapshotBytes(bytes);
  if (digest !== null && `sha256:${sha256Hex(view)}` !== digest) return fail('digest_mismatch', digest);
  let value: unknown;
  try {
    value = JSON.parse(view.toString('utf8'));
    // Compared as bytes: text decoding would hide invalid UTF-8 behind replacement characters.
    if (!canonicalBytes(value).equals(view)) return fail('not_canonical', 'bytes are not canonical JSON');
  } catch {
    return fail('not_canonical', 'bytes are not canonical JSON');
  }
  if (!isPlainObject(value)) return fail('malformed', 'not a JSON object');
  if (!KNOWN_SCHEMAS.includes(value.schema)) return fail('unknown_format', 'a schema this build does not know');
  if (value.schema !== schema) return fail('malformed', `another kind of object, expected ${schema}`);
  return { ok: true, value } as Parsed<JsonObject>;
}

function parseSetEntry(value: unknown): EligibilitySetEntry | null {
  if (!isPlainObject(value) || !hasExactKeys(value, ['count', 'bits', 'shards'])) return null;
  const { count, bits, shards } = value;
  if (!Number.isSafeInteger(count) || (count as number) < 0 || !isValidBits(bits)) return null;
  if (!Array.isArray(shards) || shards.length !== 2 ** bits) return null;
  if (!shards.every((place) => place === null || isDigest(place))) return null;
  return { count: count as number, bits, shards: shards as (Digest | null)[] };
}

function parseSets(channel: Channel, value: unknown): Parsed<EligibilityRoot['sets']> {
  if (!isPlainObject(value)) return fail('malformed', 'sets is not an object');
  const names = Object.keys(value);
  const expected = CHANNEL_SETS[channel];
  if (names.length !== expected.length || !names.every((name) => isSetOfChannel(channel, name))) {
    return fail('unknown_format', `sets ${names.join(', ')}; channel ${channel} has ${expected.join(', ')}`);
  }
  const sets: EligibilityRoot['sets'] = {};
  for (const name of expected) {
    const entry = parseSetEntry(value[name]);
    if (!entry) return fail('malformed', `set ${name}`);
    sets[name] = entry;
  }
  return { ok: true, value: sets };
}

/** What a reader expects of a root: the digest it asked for and its own site and channel. */
export interface RootContext {
  digest: string;
  site: string;
  channel: Channel;
}

/** A root or a shard is read by digest: a reader that has none is a caller error, never an unchecked read. */
function requireDigest(digest: unknown): string {
  if (!isDigest(digest)) throw new TypeError('eligibility: a root or shard is parsed against its sha256 digest');
  return digest;
}

/** The reader's context, read once: every check and the result use the same values. */
function snapshotRootContext(asked: RootContext): Readonly<RootContext> {
  const context = Object.freeze({ digest: asked.digest, site: asked.site, channel: asked.channel });
  if (!isChannel(context.channel)) throw new TypeError('eligibility: unknown channel');
  return context;
}

/** Parses a root read by digest. */
export function parseRoot(bytes: Uint8Array, asked: RootContext): Parsed<EligibilityRoot> {
  const context = snapshotRootContext(asked);
  const digest = requireDigest(context.digest);
  const decoded = decodeStandalone(bytes, ELIGIBILITY_LIMITS.rootMaxBytes, ROOT_SCHEMA, digest);
  if (!decoded.ok) return decoded;
  const value = decoded.value;
  if (!hasExactKeys(value, ['schema', 'site', 'channel', 'sets'])) return fail('malformed', 'root fields');
  if (typeof value.site !== 'string' || typeof value.channel !== 'string') return fail('malformed', 'site, channel');
  if (value.site !== context.site || value.channel !== context.channel) {
    return fail('wrong_context', 'root of another site or channel');
  }
  const sets = parseSets(context.channel, value.sets);
  if (!sets.ok) return sets;
  return { ok: true, value: { schema: ROOT_SCHEMA, site: context.site, channel: context.channel, sets: sets.value } };
}

/** What a reader expects of a shard: the digest the root names and the root's place for it. */
export interface ShardContext {
  digest: string;
  set: SetName;
  bits: number;
  shard: number;
}

function checkShardContext(context: ShardContext): void {
  const { set, bits, shard } = context;
  if (!isSetName(set) || !isValidBits(bits) || !Number.isSafeInteger(shard) || shard < 0 || shard >= 2 ** bits) {
    throw new RangeError('eligibility: no such shard place');
  }
}

/** True when members are sorted, unique, each of the full shape of the set, and all in this place. */
function membersBelong(members: unknown[], context: ShardContext): boolean {
  const { set, bits, shard } = context;
  for (let i = 0; i < members.length; i += 1) {
    const member = members[i];
    if (!isMemberOf(set, member) || shardNumber(set, member, bits) !== shard) return false;
    if (i > 0 && !((members[i - 1] as string) < member)) return false;
  }
  return true;
}

/**
 * Parses a shard read by the digest a root names, for exactly the place it is asked for. The same bytes asked
 * for another set, width or place are refused: a digest match never skips the context rules.
 */
export function parseShard(bytes: Uint8Array, asked: ShardContext): Parsed<EligibilityShard> {
  const context = Object.freeze({ digest: asked.digest, set: asked.set, bits: asked.bits, shard: asked.shard });
  checkShardContext(context);
  const digest = requireDigest(context.digest);
  const decoded = decodeStandalone(bytes, ELIGIBILITY_LIMITS.shardMaxBytes, SHARD_SCHEMA, digest);
  if (!decoded.ok) return decoded;
  const value = decoded.value;
  // An unknown or missing set name could change what membership means: an unknown format, before the fields.
  if (!isSetName(value.set)) return fail('unknown_format', 'a set name this build does not know');
  if (!hasExactKeys(value, ['schema', 'set', 'bits', 'shard', 'members'])) return fail('malformed', 'shard fields');
  const { set, bits, shard, members } = value;
  if (set !== context.set || bits !== context.bits || shard !== context.shard) {
    return fail('wrong_context', 'shard of another set, width or place');
  }
  if (!Array.isArray(members) || members.length === 0) return fail('malformed', 'members must be a non-empty array');
  if (!membersBelong(members, context)) return fail('malformed', 'members not sorted, unique, of shape and place');
  const parsed = { schema: SHARD_SCHEMA, set: context.set, bits: context.bits, shard: context.shard, members };
  return { ok: true, value: parsed as EligibilityShard };
}

/** What a reader expects of a head record: its own site and channel, and the release id of the key. */
export interface HeadContext {
  site: string;
  channel: Channel;
  siteRelease: string;
}

/**
 * Parses a head record read by release id. There is no digest to check: it is trusted like a site release
 * (create-only under an id-bound key); the root it names is verified by digest when read.
 */
export function parseHeadRecord(bytes: Uint8Array, asked: HeadContext): Parsed<EligibilityHeadRecord> {
  const context = Object.freeze({ site: asked.site, channel: asked.channel, siteRelease: asked.siteRelease });
  const decoded = decodeStandalone(bytes, ELIGIBILITY_LIMITS.headMaxBytes, HEAD_SCHEMA, null);
  if (!decoded.ok) return decoded;
  const value = decoded.value;
  const keys = ['schema', 'site', 'channel', 'site_release', 'root', 'epoch'];
  if (!hasExactKeys(value, keys)) return fail('malformed', 'head record fields');
  const { site, channel, site_release: siteRelease, root, epoch } = value;
  if (typeof siteRelease !== 'string' || !SITE_RELEASE_PATTERN.test(siteRelease)) {
    return fail('malformed', 'site_release');
  }
  if (!isDigest(root)) return fail('malformed', 'root');
  if (!isValidEpoch(epoch)) return fail('malformed', 'epoch');
  if (site !== context.site || channel !== context.channel || siteRelease !== context.siteRelease) {
    return fail('wrong_context', 'head record of another site, channel or release');
  }
  const { site: ownSite, channel: ownChannel } = context;
  return {
    ok: true,
    value: { schema: HEAD_SCHEMA, site: ownSite, channel: ownChannel, site_release: siteRelease, root, epoch },
  };
}

/**
 * Parses the `eligibility` field of a site release: exactly `{ epoch, root }` or
 * `{ epoch, unindexed }`. Both, neither, another member or an invalid value is malformed: the release then
 * has unknown lineage. It has no size or schema of its own; it is bounded with its record.
 */
export function parseEligibilityField(value: unknown): Parsed<EligibilityField> {
  if (!isPlainObject(value)) return fail('malformed', 'eligibility field is not an object');
  const withRoot = hasExactKeys(value, ['epoch', 'root']);
  if (!withRoot && !hasExactKeys(value, ['epoch', 'unindexed'])) {
    return fail('malformed', 'exactly one of root and unindexed, beside epoch');
  }
  // Each member is read once: the result is built from the values that were checked.
  const epoch = value.epoch;
  const other = withRoot ? value.root : value.unindexed;
  if (!isValidEpoch(epoch)) return fail('malformed', 'epoch must be a non-negative safe integer');
  if (withRoot) {
    if (!isDigest(other)) return fail('malformed', 'root must be sha256:<64 hex>');
    return { ok: true, value: { epoch, root: other } };
  }
  const reason = UNINDEXED_REASONS.find((known) => known === other);
  if (!reason) return fail('malformed', 'unindexed is not a known reason');
  return { ok: true, value: { epoch, unindexed: reason } };
}
