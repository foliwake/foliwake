// Every store read of the origin for release records, refs and bodies: the raw reader does one GET per
// call and has no cache of its own; the policy here stays this origin's.
//
// Code release records are checked against their IDs before caching. Other records remain trusted.
import type { SiteConfig } from '@foliwake/release-formats/site-config';
import { verifiedCodeSettings } from '@foliwake/release-formats/site-settings';
import { type Digest, digestBytes, hexOf } from '@foliwake/versioned-repository/canonical';
import {
  type Channel,
  type CodeReleaseId,
  type ContentReleaseId,
  type RawRecordResult,
  type SiteReleaseId as RawSiteReleaseId,
  type SiteRefRecord,
  type SiteReleaseRecord,
  type createRawReader,
  trustRecord,
} from '@foliwake/versioned-repository/foliwake-records';
import { type GetResult, StoreError } from '@foliwake/versioned-repository/store';
import { type BranchLabel, type BranchSelectionRecord, selectionKey } from '@foliwake/release-formats/branches';
import type { ComponentDescriptor } from '@foliwake/release-formats/descriptor';
import type { ShellRecord } from '@foliwake/release-formats/shell';
import { TEMPLATES_FILE, type TemplateRegistry } from '@foliwake/release-formats/templates';
import { type BoundedMap, memoryOfRecord } from './bounded-map.js';
import { Unavailable } from './errors.js';
import type { Log } from './options.js';
import type { ReadLimits } from './read-limits.js';

export const RELEASE_ID_PATTERN = /^(sr|cr|cd)_[0-9a-f]{32,64}$/;

// Keys one channel reads: its pointer and its key prefix.
export interface Layout {
  ref: string;
  prefix: string;
  env: Channel;
}

export const CHANNELS: Readonly<Record<Channel, Layout>> = {
  live: { ref: 'refs/live.json', prefix: '', env: 'live' },
  preview: { ref: 'refs/preview.json', prefix: 'preview/', env: 'preview' },
};

export const LIVE_LAYOUT = CHANNELS.live;

/** The part of a handler's state that the reads use. */
export interface ReadState {
  layout: Layout;
  reader: ReturnType<typeof createRawReader>;
  /** Store key -> parsed immutable record, counted by the memory it holds. */
  records: BoundedMap<unknown>;
  /** A decoded configuration lives only as long as its immutable code record. */
  siteConfigs: WeakMap<object, { id: string; settings: SiteConfig | null }>;
  /** Digest -> bytes. */
  bodies: BoundedMap<Buffer>;
  /**
   * Reads under way, so that a burst of misses makes one read and holds one copy, not one each: the
   * requests that reach a cold origin together prove eligibility from the same few records.
   */
  readsInProgress: Map<string, Promise<unknown>>;
  /** How often a stored object was waited for. The same number before and after some work: all of it was in memory. */
  readsBegun: number;
  limits: ReadLimits | null;
  /** The reader level of this listener: it refuses a release that asks for more. */
  settingsLevel: number;
  /** Descriptors already reported as unreadable, each logged once. */
  descriptorProblems: Set<string>;
  log: Log;
}

type RecordRead = () => Promise<RawRecordResult>;

// A StoreError becomes Unavailable (503) with the store error as its cause; anything else as is.
export async function translated<T>(key: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof StoreError) {
      throw new Unavailable(`store read failed for ${key}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

export function readObject(state: ReadState, key: string): Promise<GetResult> {
  return translated(key, () => state.reader.readObjectRaw(key));
}

export function sharedRead<T>(state: ReadState, key: string, read: () => Promise<T>): Promise<T> {
  state.readsBegun += 1;
  const reading = state.readsInProgress.get(key);
  if (reading) return reading as Promise<T>;
  const newRead = read().finally(() => state.readsInProgress.delete(key));
  state.readsInProgress.set(key, newRead);
  return newRead;
}

async function readAndKeepRecord(state: ReadState, key: string, read: RecordRead): Promise<unknown> {
  const result = await translated(key, read);
  if (result.status === 'missing') throw new Unavailable(`record ${key} is missing`);
  if (result.status === 'invalid-json') throw new Unavailable(`record ${key} is not valid JSON`);
  state.records.set(key, result.value, memoryOfRecord(result.body.length));
  return result.value;
}

// An immutable record: missing or not JSON → 503; any parsed value (null and primitives
// included) is cached by key for the handler's lifetime.
async function readRecord(
  state: ReadState,
  key: string,
  read: RecordRead = () => state.reader.readRecord(key),
): Promise<unknown> {
  if (state.records.has(key)) return state.records.get(key);
  return sharedRead(state, key, () => readAndKeepRecord(state, key, read));
}

export async function readSiteRelease(
  state: ReadState,
  id: string,
  chain: Layout = state.layout,
): Promise<SiteReleaseRecord> {
  const key = `${chain.prefix}site-releases/${id}.json`;
  const record = await readRecord(state, key, () =>
    state.reader.readSiteReleaseRecord(chain.env, id as RawSiteReleaseId),
  );
  return trustRecord('site-release', record);
}

export async function readContentRelease(state: ReadState, id: string) {
  const { layout, reader } = state;
  const key = `${layout.prefix}content-releases/${id}.json`;
  const record = await readRecord(state, key, () =>
    reader.readContentReleaseRecord(layout.env, id as ContentReleaseId),
  );
  return trustRecord('content-release', record);
}

export function checkedSettings(state: ReadState, id: string, value: unknown): SiteConfig | null {
  const known = value && typeof value === 'object' ? state.siteConfigs.get(value) : undefined;
  if (known?.id === id) return known.settings;
  const invalid = (reason: string) => new Unavailable(`code-releases/${id}.json: ${reason}`);
  const { record, settings } = verifiedCodeSettings(id, value, invalid, state.settingsLevel);
  state.siteConfigs.set(record, { id, settings });
  return settings;
}

export async function readCodeRelease(state: ReadState, id: string) {
  const key = `code-releases/${id}.json`;
  const record = await readRecord(state, key, async () => {
    const result = await state.reader.readCodeReleaseRecord(id as CodeReleaseId);
    if (result.status === 'ok') checkedSettings(state, id, result.value);
    return result;
  });
  return trustRecord('code-release', record);
}

// code/<cd>/shell.json of a code release (trusted, as above).
export async function readShell(state: ReadState, codeReleaseId: string, shellPath: string): Promise<ShellRecord> {
  return (await readRecord(state, `code/${codeReleaseId}/${shellPath}`)) as ShellRecord;
}

// A JSON file the engine generated at a code release root (trusted, as above).
export async function readCodeJson(state: ReadState, codeReleaseId: string, file: string): Promise<unknown> {
  return readRecord(state, `code/${codeReleaseId}/${file}`);
}

// A code release's component descriptor, possibly not an object (trusted, as above).
export async function readDescriptor(
  state: ReadState,
  codeReleaseId: string,
  file: string,
): Promise<Partial<ComponentDescriptor> | null> {
  return (await readRecord(state, `code/${codeReleaseId}/${file}`)) as Partial<ComponentDescriptor> | null;
}

// The descriptor for the shell's component stylesheet links only: a missing, unreadable
// or non-JSON descriptor gives null (the page is served without the links, and the
// loader reports the problem in the browser), logged once per key. Failures are not
// cached, so a store that recovers is read again.
export async function readOptionalDescriptor(
  state: ReadState,
  codeReleaseId: string,
  file: string,
): Promise<Partial<ComponentDescriptor> | null> {
  try {
    return await readDescriptor(state, codeReleaseId, file);
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    const key = `code/${codeReleaseId}/${file}`;
    if (!state.descriptorProblems.has(key)) {
      state.descriptorProblems.add(key);
      state.log(`[origin] ${key}: ${error.message}; serving pages without component stylesheet links`);
    }
    return null;
  }
}

// A code release's template registry (trusted, as above); null when its record lists none,
// which costs no read. Listed and unreadable is 503, as for the shell: a template page
// served without its files would look like a working page.
export async function readTemplates(
  state: ReadState,
  codeReleaseId: string,
  codeRelease: { files: Record<string, unknown> },
): Promise<TemplateRegistry | null> {
  if (!Object.hasOwn(codeRelease.files, TEMPLATES_FILE)) return null;
  return (await readRecord(state, `code/${codeReleaseId}/${TEMPLATES_FILE}`)) as TemplateRegistry;
}

// A branch selection record (trusted, as readSelection() in src/branches/names.ts does).
export async function readSelection(state: ReadState, label: BranchLabel, id: string): Promise<BranchSelectionRecord> {
  return (await readRecord(state, selectionKey(label, id))) as BranchSelectionRecord;
}

// A mutable JSON object, never cached: null when missing; a stored JSON null is null too, and
// other falsy values are returned as they are (callers treat every falsy ref as no ref).
export async function readMutable(
  state: ReadState,
  key: string,
  read: RecordRead = () => state.reader.readRecord(key),
): Promise<unknown> {
  const result = await translated(key, read);
  if (result.status === 'missing') return null;
  if (result.status === 'invalid-json') throw new Unavailable(`${key} is not valid JSON`);
  return result.value;
}

// A channel's site ref (refs/live.json, refs/preview.json): null when missing (trusted, as above).
export async function readRef(state: ReadState, chain: Layout): Promise<SiteRefRecord | null> {
  const ref = await readMutable(state, chain.ref, () => state.reader.readRefRecord(chain.env));
  return ref === null ? null : trustRecord('site-ref', ref);
}

// The pointer of this listener's channel (refs/live.json or refs/preview.json).
export function readChannelRef(state: ReadState): Promise<SiteRefRecord | null> {
  return readRef(state, state.layout);
}

async function readAndKeepBody(state: ReadState, digest: Digest): Promise<Buffer> {
  const result = await readObject(state, `${state.layout.prefix}blobs/sha256/${hexOf(digest)}`);
  if (result.status !== 'ok') throw new Unavailable(`body ${digest} is missing`);
  if (digestBytes(result.body) !== digest) throw new Unavailable(`body ${digest} failed its digest check`);
  state.bodies.set(digest, result.body);
  return result.body;
}

export async function readBody(state: ReadState, digest: Digest): Promise<Buffer> {
  const cached = state.bodies.get(digest);
  if (cached) return cached;
  return sharedRead(state, digest, () => readAndKeepBody(state, digest));
}
