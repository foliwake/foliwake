// Store reads of the historical origin (origin.ts): retained objects and records of one site through
// its raw reader, verified against their recorded digests, the release view, the page list of a
// version and the availability check of a release.

import { verifiedCodeSettings } from '@foliwake/release-formats/site-settings';
import { type RawRecordResult, memoryOfRecord } from '@foliwake/versioned-repository/foliwake-records';

import { digestBytes } from '../shared/canonical.js';
import type {
  CodeReleaseId,
  CodeReleaseRecord,
  ContentEntry,
  ContentReleaseId,
  ContentReleaseRecord,
  SiteReleaseRecord,
} from '../publish/records.js';
import type { ShellRecord } from '../publish/code.js';
import { TEMPLATES_FILE, parseTemplateRegistry } from '@foliwake/release-formats/templates';
import { viewRefusal } from '../files/side-view.js';
import { StoreError } from '../store/errors.js';
import { openablePath } from './access.js';
import { type HistoryEntry, HistoryUnavailable } from './chain.js';
import { largeMediaProblem } from './large-media.js';
import {
  type Availability,
  type HistoryPages,
  HISTORY_PAGES_DEFAULT,
  HISTORY_PAGES_MAX,
  HistoryProblem,
  type ReleaseView,
  type SiteState,
  mediaMatches,
} from './origin-types.js';

// One store read of this origin: a store failure is its 503.
async function fromStore<T>(key: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof StoreError)
      throw new HistoryProblem(503, 'store-unreachable', `The storage did not answer for ${key}: ${error.message}`);
    throw error;
  }
}

export async function readObject(state: SiteState, key: string): Promise<Buffer | null> {
  const got = await fromStore(key, () => state.reader.readObjectRaw(key));
  return got.status === 'ok' ? got.body : null;
}

/** Why this origin, which holds what it sends whole, does not send a retained media file (side-view.ts); or null. */
export function refusalToShow(state: SiteState, key: string): Promise<string | null> {
  return fromStore(key, () => viewRefusal(state.config.store, key));
}

// A retained release record through the raw reader, with this origin's policy: cached by key once
// valid (records are immutable), missing → 404, not JSON or not an object → 500 integrity.
export async function readRecord<T>(state: SiteState, key: string, read: () => Promise<RawRecordResult>): Promise<T> {
  if (state.records.has(key)) return state.records.get(key) as T;
  let got: RawRecordResult;
  try {
    got = await read();
  } catch (error) {
    if (error instanceof StoreError)
      throw new HistoryProblem(503, 'store-unreachable', `The storage did not answer for ${key}: ${error.message}`);
    throw error;
  }
  if (got.status === 'missing')
    throw new HistoryProblem(404, 'missing-record', `The retained record ${key} is missing from storage.`);
  if (got.status === 'invalid-json')
    throw new HistoryProblem(500, 'integrity', `The retained record ${key} is not valid JSON.`);
  const value = got.value;
  if (!value || typeof value !== 'object')
    throw new HistoryProblem(500, 'integrity', `The retained record ${key} is not a record.`);
  state.records.set(key, value, memoryOfRecord(got.body.length));
  return value as T;
}

/**
 * The page shell of a version's code release, verified against the digest
 * the code release declares for it BEFORE it is parsed, cached or used. An
 * absent or mismatched digest makes the version unavailable; current code
 * is never substituted.
 */
export async function readShell(state: SiteState, view: ReleaseView): Promise<ShellRecord> {
  const key = `code/${view.sr.code_release}/${view.cd.shell}`;
  if (state.records.has(key)) return state.records.get(key) as ShellRecord;
  const digest =
    typeof view.cd.shell === 'string' && Object.hasOwn(view.cd.files, view.cd.shell)
      ? view.cd.files[view.cd.shell]
      : undefined;
  if (typeof digest !== 'string')
    throw new HistoryProblem(
      500,
      'integrity',
      `Code release ${view.sr.code_release} declares no digest for its page shell ${String(view.cd.shell)}.`,
    );
  const bytes = await readObject(state, key);
  if (!bytes)
    throw new HistoryProblem(404, 'missing-record', `The retained page shell ${key} is missing from storage.`);
  if (digestBytes(bytes) !== digest)
    throw new HistoryProblem(500, 'integrity', `The retained page shell ${key} failed its digest check.`);
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new HistoryProblem(500, 'integrity', `The retained page shell ${key} is not valid JSON.`);
  }
  if (!value || typeof value !== 'object')
    throw new HistoryProblem(500, 'integrity', `The retained page shell ${key} is not a record.`);
  state.records.set(key, value, memoryOfRecord(bytes.length));
  return value as ShellRecord;
}

/**
 * The template registry of a version's code release, verified against its declared digest
 * like the page shell, since a template page without its files is not what was live.
 * Null when the record lists none.
 */
export async function readTemplates(state: SiteState, view: ReleaseView): Promise<unknown> {
  if (!Object.hasOwn(view.cd.files, TEMPLATES_FILE)) return null;
  const key = `code/${view.sr.code_release}/${TEMPLATES_FILE}`;
  if (state.records.has(key)) return state.records.get(key);
  const bytes = await readObject(state, key);
  if (!bytes)
    throw new HistoryProblem(404, 'missing-record', `The retained template registry ${key} is missing from storage.`);
  if (digestBytes(bytes) !== view.cd.files[TEMPLATES_FILE])
    throw new HistoryProblem(500, 'integrity', `The retained template registry ${key} failed its digest check.`);
  const { registry } = parseTemplateRegistry(bytes.toString('utf8'));
  if (!registry) throw new HistoryProblem(500, 'integrity', `The retained template registry ${key} is not valid.`);
  state.records.set(key, registry, memoryOfRecord(bytes.length));
  return registry;
}

/**
 * The component descriptor of a version's code release, for the shell's
 * component stylesheet links, verified against its declared digest before
 * use. These links only save the loader a round trip, so a missing, altered,
 * unreadable or non-JSON descriptor gives null (no links, nothing cached); the loader
 * then fetches it itself and reports the failure on the page.
 */
export async function readDescriptor(state: SiteState, view: ReleaseView): Promise<unknown> {
  const file = view.cd.component_assets;
  if (typeof file !== 'string' || !Object.hasOwn(view.cd.files, file)) return null;
  const key = `code/${view.sr.code_release}/${file}`;
  if (state.records.has(key)) return state.records.get(key);
  let bytes: Buffer | null;
  try {
    bytes = await readObject(state, key);
  } catch (error) {
    if (error instanceof HistoryProblem) return null; // the storage did not answer
    throw error;
  }
  if (!bytes || digestBytes(bytes) !== view.cd.files[file]) return null;
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  state.records.set(key, value, memoryOfRecord(bytes.length));
  return value;
}

export async function readView(state: SiteState, release: string): Promise<ReleaseView | null> {
  let entry: HistoryEntry | null;
  try {
    entry = await state.history.entry(release);
  } catch (error) {
    if (error instanceof HistoryUnavailable)
      throw new HistoryProblem(error.problem === 'store-unreachable' ? 503 : 500, error.problem, error.message);
    throw error;
  }
  if (!entry) return null;
  const sr = state.history.record(release) as SiteReleaseRecord;
  const crKey = `content-releases/${sr.content_release}.json`;
  const cdKey = `code-releases/${sr.code_release}.json`;
  const cr = await readRecord<ContentReleaseRecord>(state, crKey, () =>
    state.reader.readContentReleaseRecord('live', sr.content_release as ContentReleaseId),
  );
  const cd = await readRecord<CodeReleaseRecord>(state, cdKey, () =>
    state.reader.readCodeReleaseRecord(sr.code_release as CodeReleaseId),
  );
  if (!cr.entries || typeof cr.entries !== 'object')
    throw new HistoryProblem(500, 'integrity', `content release ${sr.content_release} has no entries`);
  if (!cd.files || typeof cd.files !== 'object')
    throw new HistoryProblem(500, 'integrity', `code release ${sr.code_release} has no files`);
  verifiedCodeSettings(sr.code_release, cd, (reason) => new HistoryProblem(500, 'integrity', `${cdKey}: ${reason}`));
  return { entry, sr, cr, cd };
}

export async function listPages(
  state: SiteState,
  release: string,
  { cursor, limit }: { cursor: string | null; limit: number },
): Promise<HistoryPages | null> {
  const view = await readView(state, release);
  if (!view) return null;
  const paths = Object.keys(view.cr.entries).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const start =
    cursor === null || cursor === '' ? 0 : /^(0|[1-9][0-9]{0,8})$/.test(cursor) ? Number(cursor) : Number.NaN;
  if (!Number.isInteger(start) || start > paths.length) throw new RangeError('unknown page cursor');
  const size = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), HISTORY_PAGES_MAX) : HISTORY_PAGES_DEFAULT;
  const entries = paths.slice(start, start + size).map((pagePath) => {
    const title = (view.cr.entries[pagePath] as ContentEntry | undefined)?.metadata?.title;
    return {
      path: pagePath,
      title: typeof title === 'string' && title.trim() ? title.trim() : null,
      openable: openablePath(pagePath),
    };
  });
  const end = start + entries.length;
  return {
    entries,
    next: end < paths.length ? String(end) : null,
    total: paths.length,
    hasRoot: Object.hasOwn(view.cr.entries, '/'),
  };
}

type ObjectProblem = Availability['problems'][number]['problem'];

async function objectProblem(
  state: SiteState,
  key: string,
  verify: (bytes: Buffer) => boolean,
): Promise<ObjectProblem | null> {
  if ((await refusalToShow(state, key)) !== null)
    return fromStore(key, () => largeMediaProblem(state.config.store, key));
  const bytes = await readObject(state, key);
  if (!bytes) return 'missing';
  return verify(bytes) ? null : 'corrupt';
}

export async function checkAvailability(state: SiteState, release: string): Promise<Availability | null> {
  const checkedAt = new Date().toISOString();
  let view: ReleaseView | null;
  try {
    view = await readView(state, release);
  } catch (error) {
    if (error instanceof HistoryProblem && error.kind !== 'store-unreachable') {
      return {
        state: 'unavailable',
        checkedAt,
        objects: 0,
        problems: [{ object: error.message, problem: error.kind === 'missing-record' ? 'missing' : 'corrupt' }],
      };
    }
    throw error;
  }
  if (!view) return null;
  const problems: Availability['problems'] = [];
  const objects: Array<[string, (bytes: Buffer) => boolean]> = [];
  for (const entry of Object.values(view.cr.entries)) {
    for (const body of [entry.body, ...(entry.full === undefined ? [] : [entry.full.body])])
      objects.push([`blobs/sha256/${String(body).replace(/^sha256:/, '')}`, (b) => digestBytes(b) === body]);
    for (const media of entry.media ?? []) objects.push([media, (b) => mediaMatches(media, b)]);
  }
  for (const [file, digest] of Object.entries(view.cd.files))
    objects.push([`code/${view.sr.code_release}/${file}`, (b) => digestBytes(b) === digest]);
  const unique = new Map(objects);
  for (const [key, verify] of unique) {
    const problem = await objectProblem(state, key, verify);
    if (problem) problems.push({ object: key, problem });
  }
  try {
    await readShell(state, view);
  } catch (error) {
    if (!(error instanceof HistoryProblem) || error.kind === 'store-unreachable') throw error;
    return {
      state: 'unavailable',
      checkedAt,
      objects: unique.size,
      problems: [
        ...problems,
        {
          object: `code/${view.sr.code_release}/${view.cd.shell}`,
          problem: error.kind === 'missing-record' ? 'missing' : 'corrupt',
        },
      ],
    };
  }
  return { state: problems.length ? 'partially_unavailable' : 'available', checkedAt, objects: unique.size, problems };
}
