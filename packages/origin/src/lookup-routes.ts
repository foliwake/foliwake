// Serving lookups, the public parts of collections (docs/contracts/releases-delivery.md §3.10). `<target>.json` names
// the current version; everything else lies below a version. An old version is proved in constant work: the live
// reference, its site release and the lookup's history say whether it was live, and nothing walks the releases.
import {
  isLookupVersionId,
  LOOKUP_LIMITS,
  LOOKUP_NAME,
  lookupList,
  lookupSummary,
  type LookupVersion,
  type LookupVersionId,
} from '@foliwake/release-formats/lookups';
import { canonicalBytes } from '@foliwake/versioned-repository/canonical';
import type {
  SiteRefRecord,
  SiteReleaseLookup,
  SiteReleaseRecord,
} from '@foliwake/versioned-repository/foliwake-records';

import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import type { BranchHost } from './hosts.js';
import {
  answerCurrent,
  answerLookupError,
  answerLookupUnsupported,
  answerOfVersion,
  type LookupAnswer,
  type LookupErrorCode,
} from './lookup-answers.js';
import { type LookupPast, readLookupFile, readLookupPast, readLookupVersion } from './lookup-reads.js';
import { LIVE_LAYOUT, readChannelRef, readRef, readSiteRelease } from './release-reads.js';
import type { Exchange } from './responses.js';
import { isAssetRoute, isIndexPath, requestQuery } from './route-shapes.js';

/** An address below a version: the lookup's target, the version, and what follows. */
interface LookupAddress {
  target: string;
  version: LookupVersionId;
  rest: string;
}

const VERSION_SEGMENT = /^(\/.+?)\/(cp_[0-9a-f]{64})(?:\/(.*))?$/;

/** Below something that only resembles a version. An index may have such an address, in lower case. */
const MISSPELT_VERSION = /^\/.+\/cp_[^/]*\/.+\.json$/;

/** No page and no index has a version as a segment, so the text of a path tells a lookup. */
export function isLookupPath(pathname: string): boolean {
  if (isAssetRoute(pathname)) return false;
  return VERSION_SEGMENT.test(pathname) || (MISSPELT_VERSION.test(pathname) && !isIndexPath(pathname));
}

function lookupAddress(pathname: string): LookupAddress | null {
  const [, target, version, rest = ''] = VERSION_SEGMENT.exec(pathname) ?? [];
  return target !== undefined && isLookupVersionId(version) ? { target, version, rest } : null;
}

/** A delivery with access rules, its own response cache or bounded reads (the Worker) does not answer lookups yet. */
const isDeliveryWithout = ({ access, limits, responseCache }: HandlerState) =>
  access !== null || limits !== null || responseCache !== null;

/** Errors as the contract has them: what cannot be read is 503 in JSON, and the log says why. */
async function answering(state: HandlerState, exchange: Exchange, answer: () => Promise<void>): Promise<void> {
  try {
    await answer();
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    state.log(`[origin] 503 for a lookup: ${error.message}`);
    answerLookupError(state, exchange, 'unavailable');
  }
}

type Named = { name: string; entry: SiteReleaseLookup };

function lookupAt({ lookups = {} }: SiteReleaseRecord, target: string): Named | null {
  const found = Object.entries(lookups).find(([, entry]) => entry.target === target);
  return found === undefined ? null : { name: found[0], entry: found[1] };
}

const readLive = (state: HandlerState): Promise<SiteRefRecord | null> => readRef(state, LIVE_LAYOUT);

/** What live, as `ref` names it, says of the versions at a target; null: no version was ever live there. */
async function pastAt(state: HandlerState, ref: SiteRefRecord | null, target: string): Promise<LookupPast | null> {
  const live = ref === null ? null : lookupAt(await readSiteRelease(state, ref.site_release, LIVE_LAYOUT), target);
  const history = live?.entry.history;
  return history === undefined ? null : readLookupPast(state, live!.name, history);
}

/** Null: the version is answered. A preview has its own version too; the history, withdrawals included, is live's. */
async function refusalOf(
  state: HandlerState,
  live: SiteRefRecord | null,
  { target, version }: LookupAddress,
): Promise<LookupErrorCode | null> {
  const past = await pastAt(state, live, target);
  if (past?.withdrawn.has(version)) return 'withdrawn';
  if (past?.live.has(version)) return null;
  if (state.channel !== 'preview') return 'unknown_version';
  const ref = await readChannelRef(state);
  const own = ref === null ? null : lookupAt(await readSiteRelease(state, ref.site_release), target);
  return own?.entry.version === version ? null : 'unknown_version';
}

interface Place {
  language: string;
  scope: string | null;
  /** Null: the list of the scope. */
  key: string | null;
}

/** `<language>/<scope>/<key>.json`, `<language>/<scope>.json`, and both without the scope for a collection without. */
function placeOf(rest: string, { scoped }: LookupVersion): Place | LookupErrorCode {
  const segments = rest.replace(/\.json$/, '').split('/');
  const [language = '', ...below] = segments;
  const scope = scoped ? below.shift() : null;
  if (language === '') return 'unknown_language';
  if (scope === undefined) return 'unknown_scope';
  if (below.length > 1 || !rest.endsWith('.json')) return 'unknown_key';
  return { language, scope, key: below[0] ?? null };
}

/** Null: no `keys` in the query, so every record. */
function askedKeys(query: string): string[] | null | 'bad_keys' {
  const given = new URLSearchParams(query).getAll('keys');
  if (given.length === 0) return null;
  const keys = given[0]!.split(',');
  const isGood = given.length === 1 && keys.length <= LOOKUP_LIMITS.keys && keys.every((key) => LOOKUP_NAME.test(key));
  return isGood ? keys : 'bad_keys';
}

/** What a version answers at a place. */
async function answerAt(
  state: HandlerState,
  exchange: Exchange,
  version: LookupVersion,
  place: Place,
): Promise<LookupAnswer | LookupErrorCode> {
  const { language, scope, key } = place;
  const files = version.files.filter((item) => item.language === language);
  if (files.length === 0) return 'unknown_language';
  const file = files.find((item) => item.scope === scope);
  if (file === undefined) return 'unknown_scope';
  const keys = key === null ? askedKeys(requestQuery(exchange.req)) : null;
  if (keys === 'bad_keys') return keys;
  const { digest } = file;
  const { bytes, records } = await readLookupFile(state, file, version.fields);
  if (key !== null) {
    const record = records.get(key);
    return record === undefined ? 'unknown_key' : { of: { digest, key }, body: Buffer.from(record, 'utf8') };
  }
  if (keys === null) return { of: { digest }, body: bytes };
  const list = lookupList(
    place,
    keys.map((asked) => records.get(asked) ?? null),
  );
  return { of: { digest, keys }, body: Buffer.from(list, 'utf8') };
}

async function answerBelow(state: HandlerState, exchange: Exchange, { version: id, rest }: LookupAddress) {
  const version = await readLookupVersion(state, id);
  const place = placeOf(rest, version);
  return typeof place === 'string' ? place : answerAt(state, exchange, version, place);
}

/** How often live may change while one answer is made. */
const ATTEMPTS = 5;

/**
 * The answer as live has it at the end: a version that is withdrawn while the storage is read is not answered. When
 * everything was in memory nothing can have happened in between, and live is asked once.
 */
async function settledAnswer(state: HandlerState, exchange: Exchange, address: LookupAddress) {
  let live = await readLive(state);
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const before = state.readsBegun;
    const refusal = await refusalOf(state, live, address);
    if (refusal !== null) return refusal;
    const answer = await answerBelow(state, exchange, address);
    if (state.readsBegun === before) return answer;
    const now = await readLive(state);
    if (now?.site_release === live?.site_release) return answer;
    live = now;
  }
  throw new Unavailable(`live changed ${ATTEMPTS} times while ${address.version} was read`);
}

/** GET, HEAD below `<target>/<version>/`. */
export function serveLookup(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  branchHost: BranchHost,
): Promise<void> {
  return answering(state, exchange, async () => {
    if (isDeliveryWithout(state)) return answerLookupUnsupported(state, exchange, 'delivery');
    if (branchHost.explicit) return answerLookupUnsupported(state, exchange, 'branch-host');
    const address = lookupAddress(pathname);
    if (address === null) return answerLookupError(state, exchange, 'unknown_version');
    const answer = await settledAnswer(state, exchange, address);
    if (typeof answer === 'string') return answerLookupError(state, exchange, answer);
    answerOfVersion(state, exchange, answer);
  });
}

/** Whether a path that is no index belongs to a lookup of the release: its current address, or one below it. */
function lookupAbove(release: SiteReleaseRecord, pathname: string): Named | null {
  const isIn = (entry: SiteReleaseLookup) =>
    pathname === `${entry.target}.json` || pathname.startsWith(`${entry.target}/`);
  const found = Object.entries(release.lookups ?? {}).find(([, entry]) => isIn(entry));
  return found === undefined ? null : { name: found[0], entry: found[1] };
}

/** A preview names no version that live has withdrawn. Live itself never does. */
async function isGone(state: HandlerState, target: string, version: string): Promise<boolean> {
  if (state.channel !== 'preview') return false;
  const past = await pastAt(state, await readLive(state), target);
  return past?.withdrawn.has(version) === true;
}

/**
 * The current version at `<target>.json`, in the release the caller has read; false: the path belongs to no lookup.
 * Below a target without a version of the right form there is no version either.
 */
export async function serveCurrentLookup(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  { ref, release }: { ref: SiteRefRecord; release: SiteReleaseRecord },
): Promise<boolean> {
  const found = lookupAbove(release, pathname);
  if (found === null) return false;
  const { target, version: id } = found.entry;
  await answering(state, exchange, async () => {
    if (isDeliveryWithout(state)) return answerLookupUnsupported(state, exchange, 'delivery');
    if (pathname !== `${target}.json`) return answerLookupError(state, exchange, 'unknown_version');
    if (id === undefined || (await isGone(state, target, id)))
      return answerLookupError(state, exchange, 'not_published');
    const version = await readLookupVersion(state, id);
    const body = canonicalBytes(lookupSummary(id, version));
    answerCurrent(state, exchange, ref.generation, { of: { current: id }, body });
  });
  return true;
}
