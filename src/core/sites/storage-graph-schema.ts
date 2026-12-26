// `sites.storageGraph`: its input and its answer, `foliwake.storage-graph/1`. The answer names storage keys, sizes and
// release IDs; never a bucket, an endpoint or a path of the server.
import { z } from 'zod';

import { isNormalizedPath, isValidId } from '../../content/paths.js';
import { siteId, siteReleaseId } from '../release-ids.js';

/** Pages of one request over HTTP; the server's own CLI may ask for more. */
export const MAX_PAGES = 5;
export const MAX_PAGES_LOCAL = 50;

const selector = z.union([
  z.strictObject({ id: z.string().refine(isValidId) }),
  z.strictObject({ path: z.string().refine(isNormalizedPath) }),
]);

const limit = z.number().int().positive().optional();

/** The limits a request may name. Only the server's own CLI may; every other caller gets the defaults. */
const limits = z.strictObject({
  checks: limit,
  timeMs: limit,
  records: limit,
  recordBytes: limit,
  historyRecords: limit,
  nodes: limit,
  edges: limit,
  outputBytes: limit,
});

export const storageGraphInput = z
  .strictObject({
    site: siteId,
    pages: z.array(selector).min(1).max(MAX_PAGES_LOCAL),
    channel: z.enum(['live', 'preview']).default('live'),
    /** A release of the live history; absent: the current one. */
    at: siteReleaseId.optional(),
    /** Compare with the release before. */
    diff: z.boolean().default(false),
    /** Read the storage again, also when an answer of the last seconds is kept. */
    refresh: z.boolean().default(false),
    limits: limits.optional(),
  })
  .refine((input) => input.at === undefined || input.channel === 'live', { path: ['at'] });

const count = z.number().int().nonnegative();
const nullable = z.string().nullable();

const stopReason = z.enum([
  'checks',
  'records',
  'record-bytes',
  'graph-size',
  'output-size',
  'database',
  'phase-time',
  'time',
  'lanes-busy',
  'store-failed',
  'client-gone',
]);

const role = z.enum([
  'body',
  'markdown',
  'data-file',
  'companion',
  'reference-image',
  'image-copy',
  'uses',
  'original',
]);

const reason = z.strictObject({
  reason: z.enum(['live', 'history', 'preview', 'operation', 'migration-preview']),
  siteRelease: z.string().optional(),
  operation: z.string().optional(),
  generation: z.number().optional(),
});

/** How many reasons of each kind there are. */
const reasonCounts = z.strictObject({
  live: count.optional(),
  history: count.optional(),
  preview: count.optional(),
  operation: count.optional(),
  'migration-preview': count.optional(),
});

const problem = z.enum([
  'OBJECT_MISSING',
  'OBJECT_CHECK_FAILED',
  'OBJECT_SIZE_DIFFERS',
  'RECORD_MISSING',
  'RECORD_TOO_LARGE',
  'RECORD_INVALID',
  'RECORD_INCONSISTENT',
  'MERGE_CONFLICT',
  'PAGE_NOT_IN_RELEASE',
]);

/** A media catalog item at the version a page is bound to. */
const item = z.strictObject({
  id: z.string(),
  version: count,
  kind: z.string(),
  ext: z.string(),
  bytes: count,
  /** What the catalog says of the item today, for a caller who may read it. No part of the release. */
  now: z.strictObject({ title: z.string(), path: z.string(), version: count }).optional(),
});

const node = z.strictObject({
  id: z.string(),
  kind: z.enum(['page', 'entry', 'record', 'object', 'item']),
  column: count,
  label: z.string().optional(),
  path: z.string().optional(),
  inRelease: z.boolean().optional(),
  facts: z.record(z.string(), z.string()).optional(),
  roles: z.array(role).optional(),
  /** Of a node of the kind `item`. */
  item: item.optional(),
  /** The first source names, or for an item the references pages name it by, and how many there are. */
  names: z.array(z.string()).optional(),
  nameCount: count.optional(),
  key: z.string().optional(),
  presence: z.enum(['present', 'missing', 'failed', 'unsupported', 'unchecked', 'not-applicable']),
  presenceBy: z.enum(['read', 'head']).optional(),
  size: count.nullable().optional(),
  contentType: z.string().optional(),
  /** What keeps it: the first reasons, how many there are, and how many of each kind. */
  referencedBy: z.strictObject({ reasons: z.array(reason), reasonCount: count, counts: reasonCounts }).optional(),
  problems: z.array(z.strictObject({ code: problem })).optional(),
});

const edge = z.strictObject({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  kind: z.enum(['record', 'in-record', 'body', 'markdown', 'lists', 'companion', 'uses', 'binds', 'original']),
  roles: z.array(role).optional(),
});

const membership = z.enum(['current', 'proven', 'unverified', 'beyond-capacity', 'broken']);

const release = z.strictObject({
  siteRelease: z.string(),
  contentRelease: nullable,
  codeRelease: nullable,
  kind: nullable,
  createdAt: nullable,
  committedAt: nullable,
  membership,
  current: z.boolean(),
});

const diffState = z.enum(['complete', 'incomplete', 'unavailable', 'not-requested']);
const changedField = z.enum(['rendering', 'source', 'markdown', 'assets', 'path', 'title', 'inRelease', 'roles']);

const diff = z.strictObject({
  schema: z.literal('foliwake.storage-graph-diff/1'),
  state: diffState,
  base: nullable,
  target: z.string(),
  nodes: z.strictObject({
    added: z.array(z.string()),
    removed: z.array(z.string()),
    changed: z.array(z.strictObject({ id: z.string(), fields: z.array(changedField) })),
  }),
  edges: z.strictObject({ added: z.array(z.string()), removed: z.array(z.string()) }),
  baseNodes: z.array(node),
  baseEdges: z.array(edge),
});

const covered = z.enum(['covered', 'incomplete', 'unknown']);
const stoppedBy = stopReason.nullable();

const coverage = z.strictObject({
  graph: z.strictObject({
    state: z.enum(['complete', 'truncated', 'incomplete']),
    nodes: count,
    edges: count,
    problems: count,
    stoppedBy,
  }),
  presence: z.strictObject({
    state: z.enum(['complete', 'partial', 'unsupported']),
    checkable: count,
    started: count,
    completed: count,
    present: count,
    missing: count,
    failed: count,
    unsupported: count,
    inFlightAtAnswer: count,
    unchecked: count,
    /** The private records the pages name: read, and counted apart from the checks. */
    records: z.strictObject({ total: count, present: count, missing: count, failed: count, unchecked: count }),
    stoppedBy,
  }),
  retention: z.strictObject({
    state: z.enum(['complete', 'partial']),
    live: covered,
    preview: covered,
    operations: covered,
    /** Why one of the three is not covered; null: it is, or an unreadable record is why (`problems`). */
    stoppedBy: z.strictObject({ live: stoppedBy, preview: stoppedBy, operations: stoppedBy }),
    history: z.strictObject({
      state: z.enum(['complete', 'partial']),
      releasesScanned: count,
      checkedTo: nullable,
      stoppedBy,
    }),
    problems: z.array(z.string()),
  }),
  diff: z.strictObject({ state: diffState }),
  /** Whether the catalog told what the items are now; absent: the answer shows no item. */
  catalog: z.strictObject({ state: z.enum(['read', 'unread', 'not-allowed']) }).optional(),
  release: membership,
});

const used = z.strictObject({
  records: count,
  recordBytes: count,
  checks: count,
  nodes: count,
  edges: count,
  timeMs: count,
});

export const storageGraphSchema = z.strictObject({
  schema: z.literal('foliwake.storage-graph/1'),
  site: z.string(),
  channel: z.enum(['live', 'preview']),
  release: release.nullable(),
  history: z.strictObject({ parent: nullable, child: nullable }),
  selectors: z.array(
    z.strictObject({
      given: selector,
      pageId: nullable,
      status: z.enum(['resolved', 'not-in-release', 'unresolved', 'unknown']),
    }),
  ),
  nodes: z.array(node),
  edges: z.array(edge),
  /** Kinds of storage left out because the caller may not see them. */
  omitted: z.array(z.string()),
  diff: diff.optional(),
  coverage,
  budget: z.strictObject({ limits: z.record(z.string(), z.number()), used }),
  observedAt: z.string(),
  cached: z.boolean(),
  request: z.strictObject({ used }).optional(),
});
