// Every limit of one inspection request, in one table: the defaults any caller gets, and the ceilings a trusted local
// operator may raise them to. A request names only the limits it raises; anything else keeps its default. The
// limits that keep the server safe for every caller (concurrency, yield intervals, the shares of the time, the size
// of a local read) cannot be raised by anyone.
import { InspectError } from './stop.js';

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

/**
 * The limits of one request: bytes, counts, rows and milliseconds, none of them an estimate. The boundary, the
 * lanes, the sinks and the walk enforce records, record bytes, local reads, intent rows and bytes, the busy timeout,
 * checks, the history share, nodes, edges, yields, time and concurrency. `reasons`, `outputBytes` and the shares are
 * declared here for the graph builder and its answer, which enforce them.
 */
export interface InspectLimits {
  /** Logical record reads (ok, missing, failed or refused). */
  records: number;
  /** Record bytes admitted in total. */
  recordBytes: number;
  /** Bytes of one record: the site's record ceiling, at most RECORD_MAX_CEILING. */
  recordMaxBytes: number;
  /** Reads of the state directory, and the bytes of each. */
  localReads: number;
  localReadBytes: number;
  /** Open operations read from the publisher database, and the bytes of their intents. */
  intentRows: number;
  intentBytes: number;
  /** The database's busy timeout (the time left caps it further). */
  databaseBusyMs: number;
  /** Logical `head` calls. */
  checks: number;
  /** Record reads of the history walk. */
  historyRecords: number;
  nodes: number;
  edges: number;
  /** Retention reasons kept per node (all are counted). */
  reasons: number;
  outputBytes: number;
  /** Producer calls between two yields to the event loop. */
  sinkYieldEvery: number;
  scanYieldEvery: number;
  /** Presence may use this share of the time left when it starts. */
  presenceShare: number;
  /** Reading the release before may use this share of the time left when it starts. */
  comparisonShare: number;
  /** Asking the catalog what its items are now may use this share of the time left when it starts. */
  catalogShare: number;
  timeMs: number;
  /** Store calls with work alive at once (lanes). */
  concurrency: number;
}

export type LimitName = keyof InspectLimits;

/** The largest record any request may read, whatever the site allows. */
export const RECORD_MAX_CEILING = 32 * MIB;
/** The record ceiling of a site that does not set one (the publisher's default). */
export const DEFAULT_RECORD_MAX = 12 * MIB;

export const DEFAULT_LIMITS: Readonly<InspectLimits> = Object.freeze({
  records: 64,
  recordBytes: 64 * MIB,
  recordMaxBytes: DEFAULT_RECORD_MAX,
  localReads: 4,
  localReadBytes: 64 * KIB,
  intentRows: 200,
  intentBytes: 16 * MIB,
  databaseBusyMs: 1000,
  checks: 300,
  historyRecords: 32,
  nodes: 2000,
  edges: 5000,
  reasons: 16,
  outputBytes: 4 * MIB,
  sinkYieldEvery: 256,
  scanYieldEvery: 1000,
  presenceShare: 0.7,
  comparisonShare: 0.3,
  catalogShare: 0.8,
  timeMs: 10_000,
  concurrency: 8,
});

/** What a trusted local operator may raise each limit to. A ceiling equal to the default: it cannot be raised. */
export const LOCAL_OPERATOR_CEILINGS: Readonly<InspectLimits> = Object.freeze({
  ...DEFAULT_LIMITS,
  records: 2000,
  recordBytes: GIB,
  recordMaxBytes: RECORD_MAX_CEILING,
  intentRows: 2000,
  intentBytes: 128 * MIB,
  databaseBusyMs: 5000,
  checks: 20_000,
  historyRecords: 1000,
  nodes: 20_000,
  edges: 50_000,
  reasons: 64,
  outputBytes: 32 * MIB,
  timeMs: 300_000,
});

/** Who asks, and the site's own record ceiling. */
export interface LimitAuthority {
  /** Only the server's local operator caller sets it (never an HTTP caller). */
  localOperator: boolean;
  /** The site's `maxRecordBytes`; absent: the publisher's default. */
  siteRecordMax?: number;
}

function refuse(name: string, message: string): never {
  throw new InspectError('INSPECT_LIMIT', `limit ${name}: ${message}`, { limit: name });
}

/** The limits that are a share, not a count: a fraction in (0, ceiling]. Every other limit is a whole number. */
const SHARES: ReadonlySet<LimitName> = new Set(['presenceShare', 'comparisonShare', 'catalogShare']);

function checkedValue(name: LimitName, value: unknown, ceiling: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) refuse(name, 'must be a positive number');
  if (!SHARES.has(name) && !Number.isSafeInteger(value)) refuse(name, 'must be a whole number');
  if (value > ceiling) refuse(name, `at most ${ceiling}`);
  return value;
}

/** The record ceiling of a request: the site's own, never above RECORD_MAX_CEILING. */
function siteRecordMax(authority: LimitAuthority): number {
  return Math.min(authority.siteRecordMax ?? DEFAULT_RECORD_MAX, RECORD_MAX_CEILING);
}

/**
 * The limits of one request. Any limit named in `requested` needs `localOperator`. It may be lowered, or raised up
 * to its ceiling; a limit whose ceiling is its default can only be lowered. Throws InspectError('INSPECT_LIMIT').
 */
export function resolveLimits(requested: Partial<Record<string, unknown>>, authority: LimitAuthority): InspectLimits {
  const limits: InspectLimits = { ...DEFAULT_LIMITS, recordMaxBytes: siteRecordMax(authority) };
  const ceilings: InspectLimits = { ...LOCAL_OPERATOR_CEILINGS, recordMaxBytes: siteRecordMax(authority) };
  const names = Object.keys(requested).filter((name) => requested[name] !== undefined);
  // Own names of the table only: an inherited name (`toString`) is no limit.
  if (names.length > 0 && !authority.localOperator) refuse(names[0]!, 'raised limits need the local operator');
  for (const name of names) {
    if (!Object.hasOwn(DEFAULT_LIMITS, name)) refuse(name, 'unknown limit');
    const key = name as LimitName;
    limits[key] = checkedValue(key, requested[name], ceilings[key]);
  }
  return limits;
}
