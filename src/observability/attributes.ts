// What a span may carry: a fixed allow-list of attribute keys, each with the one form its value
// may take. Nothing else is ever set on a span (./otel.ts): no URL, header, key, token, path,
// message or content, whatever a caller passes as a label, counter or error.
//
// - Identifiers come from withContext() and timing labels (./context.ts, ./timings.ts). Each
//   label name maps to one key; a value not of that key's form is recorded as "invalid". Labels
//   without a key here (an editor-integration command or connection) are not recorded on spans.
// - Counters come from count() (./timings.ts). Three are recorded, inclusively, when a span
//   ends; the others stay in timing reports.
// - A value of the right form is still recorded as "invalid" when it holds one of the current site's
//   private values (its bucket, storage address, keys: the scope withContext() entered), looks like a
//   secret (the log redaction patterns of ./sinks.ts), or the site's values could not be read.
// - An error is recorded as the span's status (no description) and, when it carries one, its code
//   (`DEPLOY_BUSY`, `ENOENT`): never its message, which may hold a path, URL or value.
import { isValidBranchName } from '@foliwake/release-formats/branches';

import { currentScrub, valuesWithheld } from './scope.js';
import { isThenable } from './thenable.js';
import { SECRET_PATTERNS } from './sinks.js';

export const INVALID = 'invalid';

/** A span name: a phase name (SAFE_NAME of ./timings.ts), at most 64 characters; anything else is "invalid". */
const SPAN_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*$/;
export const spanName = (name: string): string => (name.length <= 64 && SPAN_NAME.test(name) ? name : INVALID);

/** The form of a site or organization ID (SITE_ID of src/sites/config.ts). */
export const ID_FORM = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The form of an engine revision (src/shared/revision.ts). */
const REVISION_FORM = /^[0-9a-f]{40}(?:[0-9a-f]{24})?(?:\+dirty)?$/;
/** A core operation `co_…` (src/core/operations/table.ts). */
const OPERATION_FORM = /^co_[0-9a-f]{32}$/;
/** A dashboard job `job_…` (src/admin/operations.ts). */
const JOB_FORM = /^job_[0-9a-f]{16}$/;
const MAX_BRANCH = 80;

const branch = (value: string): boolean => value.length <= MAX_BRANCH && isValidBranchName(value);

interface LabelRule {
  key: string;
  valid: (value: string) => boolean;
}

const byForm = (key: string, form: RegExp): LabelRule => ({ key, valid: (value) => form.test(value) });

const LABELS: Readonly<Record<string, LabelRule>> = {
  site: byForm('foliwake.site', ID_FORM),
  org: byForm('foliwake.org', ID_FORM),
  operation: byForm('foliwake.operation', OPERATION_FORM),
  job: byForm('foliwake.job', JOB_FORM),
  engine: byForm('foliwake.engine.revision', REVISION_FORM),
  branch: { key: 'foliwake.branch', valid: branch },
};

/** A release label: its key follows from the ID's prefix (site, code or content release). */
const RELEASES: ReadonlyArray<{ form: RegExp; key: string }> = [
  { form: /^sr_[0-9a-f]{32}$/, key: 'foliwake.release.site' },
  { form: /^cd_[0-9a-f]{64}$/, key: 'foliwake.release.code' },
  { form: /^cr_[0-9a-f]{64}$/, key: 'foliwake.release.content' },
];
/** Where a release that is none of the three is recorded ("invalid"). */
const RELEASE_INVALID_KEY = 'foliwake.release.site';

/** The counters recorded on spans (inclusive: a span's own plus its children's). */
export const COUNTERS: Readonly<Record<string, string>> = {
  'store.requests': 'foliwake.store.requests',
  'store.bytes.down': 'foliwake.store.bytes.down',
  'pages.built': 'foliwake.pages.built',
};

export const ERROR_CODE_KEY = 'foliwake.error.code';
/** On a trace's root: phases of the trace that were not recorded as spans (the span budget). */
export const DROPPED_KEY = 'foliwake.spans.dropped';

/** Every key a span may carry. */
export const ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  ...Object.values(LABELS).map((rule) => rule.key),
  ...RELEASES.map((release) => release.key),
  ...Object.values(COUNTERS),
  ERROR_CODE_KEY,
  DROPPED_KEY,
]);

/**
 * True when `value` may be recorded: it holds none of the current site's private values (nor an absolute
 * path) and no secret-shaped text, and the site's values are readable.
 */
export function recordable(value: string): boolean {
  if (valuesWithheld() || currentScrub()(value) !== value) return false;
  return SECRET_PATTERNS.every(({ pattern }) => value.search(pattern) === -1);
}

/**
 * The span attribute of the label `name` with `value`: its key and the value, or "invalid" when
 * the value is not of the key's form; null for a label that spans do not record.
 */
export function labelAttribute(name: string, value: unknown): [string, string] | null {
  if (name === 'release') {
    const release = typeof value === 'string' ? RELEASES.find((candidate) => candidate.form.test(value)) : undefined;
    return release && recordable(value as string) ? [release.key, value as string] : [release?.key ?? RELEASE_INVALID_KEY, INVALID];
  }
  const rule = LABELS[name];
  if (!rule) return null;
  return [rule.key, typeof value === 'string' && rule.valid(value) && recordable(value) ? value : INVALID];
}

const CODE_FORM = /^[A-Z][A-Z0-9_]{1,63}$/;

/** The code an error carries (a core error's or a system error's), when it has one of the code form. */
function codeOf(error: object): string | null {
  const core = (error as { coreError?: { code?: unknown } }).coreError?.code;
  const code = typeof core === 'string' ? core : (error as { code?: unknown }).code;
  return typeof code === 'string' && CODE_FORM.test(code) ? code : null;
}

/**
 * Errors that left a context with site values (vettingErrors()), and whether their code was
 * recordable there. A span often ends outside that context (a trace's root around withContext()), where
 * the site's values are no longer known: the verdict of the context the error came from holds.
 */
const vetted = new WeakMap<object, boolean>();

/** Notes whether `error`'s code is recordable in the current context; a refusal is never lifted later. */
function vetError(error: unknown): void {
  if (error === null || typeof error !== 'object' || vetted.get(error) === false) return;
  const code = codeOf(error);
  vetted.set(error, code === null || recordable(code));
}

/** Runs `fn`; an error it throws or rejects with is vetted in the current context before it leaves. */
export function vettingErrors<T>(fn: () => T): T {
  let result: T;
  try {
    result = fn();
  } catch (error) {
    vetError(error);
    throw error;
  }
  if (!isThenable(result)) return result;
  const vettedResult = Promise.resolve(result).then(undefined, (error: unknown) => {
    vetError(error);
    throw error;
  });
  return vettedResult as T;
}

/**
 * The code an error carries, when it has one of the code form and is recordable: here, and in every
 * context the error left (vettingErrors()).
 */
export function errorCode(error: unknown): string | null {
  if (error === null || typeof error !== 'object') return null;
  const code = codeOf(error);
  if (code === null || vetted.get(error) === false) return null;
  return recordable(code) ? code : null;
}
