// Serving lookups, the public parts of collections (docs/contracts/releases-delivery.md §3.10). `<target>.json` names
// the current version; everything else lies below a version. An old version is proved in constant work: the live
// reference, its site release and the lookup's history say whether it was live, and nothing walks the releases.
import {
  isLookupVersionId,
  type LookupFile,
  lookupFrame,
  LOOKUP_LIMITS,
  LOOKUP_NAME,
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
import {
  answerCurrent,
  answerLookupError,
  answerLookupUnsupported,
  answerOfVersion,
  lengthOf,
  type LookupAnswer,
  type LookupErrorCode,
} from './lookup-answers.js';
import {
  type LookupPast,
  type LookupRecords,
  readLookupFile,
  readLookupPast,
  readLookupVersion,
} from './lookup-reads.js';
import { LIVE_LAYOUT, readRef, readSiteRelease } from './release-reads.js';
import type { Exchange } from './responses.js';
import { requestQuery } from './route-shapes.js';

/** The release that a channel serves, as its reference names it. */
interface ServedRelease {
  ref: SiteRefRecord;
  release: SiteReleaseRecord;
  /** `readsBegun` of the state before the release was read. */
  readsBefore: number;
}

/** A lookup that a release names. */
interface Named {
  name: string;
  entry: SiteReleaseLookup;
}

/** An address below a version: the lookup's target, the version, and what follows. */
interface LookupAddress {
  target: string;
  version: LookupVersionId;
  rest: string;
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

const readLive = (state: HandlerState): Promise<SiteRefRecord | null> => readRef(state, LIVE_LAYOUT);

/** The lookup whose current version has this address, or whose records lie there; null: the release names none. */
function lookupAbove({ lookups = {} }: SiteReleaseRecord, pathname: string): Named | null {
  const isAbove = ({ target }: SiteReleaseLookup) => pathname === `${target}.json` || pathname.startsWith(`${target}/`);
  const found = Object.entries(lookups).find(([, entry]) => isAbove(entry));
  return found === undefined ? null : { name: found[0], entry: found[1] };
}

/** What live, as `ref` names it, says of the versions at a target; null: no version was ever live there. */
async function pastAt(state: HandlerState, ref: SiteRefRecord | null, target: string): Promise<LookupPast | null> {
  if (ref === null) return null;
  const live = lookupAbove(await readSiteRelease(state, ref.site_release, LIVE_LAYOUT), `${target}.json`);
  const history = live?.entry.history;
  return history === undefined ? null : readLookupPast(state, live!.name, history);
}

/** Null: the version is answered. A preview has its own version too; the history, withdrawals included, is live's. */
async function refusalOf(
  state: HandlerState,
  live: SiteRefRecord | null,
  served: ServedRelease,
  { target, version }: LookupAddress,
): Promise<LookupErrorCode | null> {
  const past = await pastAt(state, live, target);
  if (past?.withdrawn.has(version)) return 'withdrawn';
  if (past?.live.has(version)) return null;
  const isOwn = state.channel === 'preview' && lookupAbove(served.release, `${target}.json`)?.entry.version === version;
  return isOwn ? null : 'unknown_version';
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

/** The records asked for as the parts of one answer. The parts are those in memory: no list is built of them. */
function listOf(place: Place, { digest }: LookupFile, keys: string[], records: LookupRecords['records']) {
  const [before, after] = lookupFrame(place).map((text) => Buffer.from(text, 'utf8')) as [Buffer, Buffer];
  const parts = keys.flatMap((key, i) => [i === 0 ? before : COMMA, records.get(key) ?? NO_RECORD]);
  const answer = { of: { digest, keys }, parts: [...parts, after] };
  return lengthOf(answer.parts) > LOOKUP_LIMITS.fileBytes ? 'list_too_large' : answer;
}

const COMMA = Buffer.from(',');
const NO_RECORD = Buffer.from('null');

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
  if (keys !== null) return listOf(place, file, keys, records);
  if (key === null) return { of: { digest }, parts: [bytes] };
  const record = records.get(key);
  return record === undefined ? 'unknown_key' : { of: { digest, key }, parts: [record] };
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
async function settledAnswer(state: HandlerState, exchange: Exchange, served: ServedRelease, address: LookupAddress) {
  let live = state.channel === 'live' ? served.ref : await readLive(state);
  // On live the release itself may have been read after its reference.
  let before = state.channel === 'live' ? served.readsBefore : state.readsBegun;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const refusal = await refusalOf(state, live, served, address);
    if (refusal !== null) return refusal;
    const answer = await answerBelow(state, exchange, address);
    if (state.readsBegun === before) return answer;
    before = state.readsBegun;
    const now = await readLive(state);
    if (now?.site_release === live?.site_release) return answer;
    live = now;
  }
  throw new Unavailable(`live changed ${ATTEMPTS} times while ${address.version} was read`);
}

/** A preview names no version that live has withdrawn. Live itself never does. */
async function isGone(state: HandlerState, target: string, version: string): Promise<boolean> {
  if (state.channel !== 'preview') return false;
  const past = await pastAt(state, await readLive(state), target);
  return past?.withdrawn.has(version) === true;
}

async function answerSummary(state: HandlerState, exchange: Exchange, { ref }: ServedRelease, { entry }: Named) {
  const { target, version: id } = entry;
  if (id === undefined || (await isGone(state, target, id))) return answerLookupError(state, exchange, 'not_published');
  const version = await readLookupVersion(state, id);
  const parts = [canonicalBytes(lookupSummary(id, version))];
  answerCurrent(state, exchange, ref.generation, { of: { current: id }, parts });
}

async function answerVersioned(
  state: HandlerState,
  exchange: Exchange,
  served: ServedRelease,
  target: string,
  below: string,
) {
  const [version = '', ...rest] = below.split('/');
  if (!isLookupVersionId(version)) return answerLookupError(state, exchange, 'unknown_version');
  const answer = await settledAnswer(state, exchange, served, { target, version, rest: rest.join('/') });
  if (typeof answer === 'string') return answerLookupError(state, exchange, answer);
  answerOfVersion(state, exchange, answer);
}

/** In a preview, a lookup that only live has goes on answering its versions. */
async function pastLookupAbove(state: HandlerState, pathname: string): Promise<Named | null> {
  if (state.channel !== 'preview' || !pathname.includes('/cp_')) return null;
  const live = await readLive(state);
  const found = live && lookupAbove(await readSiteRelease(state, live.site_release, LIVE_LAYOUT), pathname);
  return found && found.entry.history !== undefined ? found : null;
}

/**
 * Answers an address that the release has given to a lookup: `<target>.json`, or anything below `<target>/`. False: it
 * belongs to no lookup, and the caller goes on. So a site without one has every address for itself.
 */
export async function serveLookup(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  served: ServedRelease,
): Promise<boolean> {
  const found = lookupAbove(served.release, pathname) ?? (await pastLookupAbove(state, pathname));
  if (found === null) return false;
  await answering(state, exchange, async () => {
    if (isDeliveryWithout(state)) return answerLookupUnsupported(state, exchange);
    const { target } = found.entry;
    if (pathname === `${target}.json`) return answerSummary(state, exchange, served, found);
    await answerVersioned(state, exchange, served, target, pathname.slice(target.length + 1));
  });
  return true;
}
