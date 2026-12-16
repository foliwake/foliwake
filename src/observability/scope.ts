// What the log sink needs from the current context but must never print: the
// private values of the site being worked on (bucket, storage address, keys,
// local folders). Set by withContext() (./context.ts), read by the scrubbing
// sink (./sinks.ts) while a record is written, in the caller's async flow.
import { AsyncLocalStorage } from 'node:async_hooks';

import type { SitePrivateValues } from '../core/runtime.js';
import type { Scrub } from '../core/scrub.js';
import { withoutAbsolutePaths } from '../shared/without-paths.js';
import { logScrubberFor } from './log-scrub.js';

/**
 * The identifiers withContext() accepts (IDs only): a site and its organization, a core operation `co_…`,
 * a dashboard job, an editor-integration command and its connection, a site,
 * content or code release (`sr_…`, `cr_…`, `cd_…`), a branch.
 */
export type ContextField = 'site' | 'org' | 'operation' | 'job' | 'command' | 'connection' | 'release' | 'branch';

/**
 * A site's private values; `unreadable` when the site's settings could not be
 * read: then nothing a caller passes can be checked, and the sink withholds every
 * value (fails safe) instead of writing it with less scrubbing.
 */
export type PrivateValues = SitePrivateValues | 'unreadable';

interface Scope {
  privateValues: PrivateValues | null;
  /** The context's identifiers as withContext() validated them (nested contexts merged). */
  fields: Readonly<Record<string, string>>;
}

const storage = new AsyncLocalStorage<Scope>();

/**
 * Runs `fn` with `privateValues` (or, when null, the enclosing context's) as the values to
 * scrub, and `fields` (validated identifiers) added to the enclosing context's.
 */
export function runInScope<T>(privateValues: PrivateValues | null, fields: Readonly<Record<string, string>>, fn: () => T): T {
  const parent = storage.getStore();
  return storage.run({ privateValues: privateValues ?? parent?.privateValues ?? null, fields: { ...parent?.fields, ...fields } }, fn);
}

/** The validated identifiers of the current context: what a withheld record may keep. */
export function contextFields(): Readonly<Record<string, string>> {
  return storage.getStore()?.fields ?? {};
}

/** True when the current context's site values are unreadable: values must be withheld. */
export function valuesWithheld(): boolean {
  return storage.getStore()?.privateValues === 'unreadable';
}

/** The scrubber of the current context: its site's private values and every absolute path. */
export function currentScrub(): Scrub {
  const privateValues = storage.getStore()?.privateValues;
  return privateValues && privateValues !== 'unreadable' ? logScrubberFor(privateValues) : (text) => withoutAbsolutePaths(text);
}
