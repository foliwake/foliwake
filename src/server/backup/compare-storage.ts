// `foliwake data compare`: after a restore, does each site's bucket show what the restored state knows? It reads the
// state databases and the two channel references of each bucket, and writes nothing. A bucket that went on after the
// backup was made has releases that the state never saw.
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { readChannelRef } from '../../operations/preview-changes.js';
import type { CredentialedSite, Site } from '../../sites/config.js';
import { STORE_FAILURE_TEXTS, storeErrorOf } from '../../store/failure-text.js';
import { openStoreToRead } from '../../store/open.js';
import { readStoredSites } from '../../tabular/stored-sites.js';
import { DataBackupError } from './data-files.js';
import { readServerProject } from './server-project.js';
import { EMPTY_STATE, type KnownRelease, type SiteState, readSiteState } from './site-facts.js';

const CHANNELS = ['live', 'preview'] as const;
export type Channel = (typeof CHANNELS)[number];

/**
 * `same`: both name one release, or neither has one. `bucket-newer`: the bucket went on after this state.
 * `bucket-older`: the bucket is behind it, for example restored from a copy or not the site's own. `different`: another
 * release at the same place, or of a place this state does not know.
 */
export type Verdict = 'same' | 'bucket-newer' | 'bucket-older' | 'different';

export interface ChannelComparison {
  channel: Channel;
  state: KnownRelease | null;
  bucket: KnownRelease | null;
  verdict: Verdict;
}

export interface SiteComparison {
  site: string;
  channels: ChannelComparison[];
  /** Why the bucket or the state could not be read (never a credential); null: both were. */
  problem: string | null;
}

export function verdictOf(state: KnownRelease | null, bucket: KnownRelease | null): Verdict {
  if (state?.release === bucket?.release) return 'same';
  if (bucket === null) return 'bucket-older';
  if (state === null) return 'bucket-newer';
  if (state.generation === null || bucket.generation === state.generation) return 'different';
  return bucket.generation! > state.generation ? 'bucket-newer' : 'bucket-older';
}

function stateOf({ dbPath }: Site): SiteState {
  if (!existsSync(dbPath)) return EMPTY_STATE;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return readSiteState(db);
  } finally {
    db.close();
  }
}

/** Why a site was not compared, in fixed words: an error's own ones may name keys, addresses and paths. */
function problemOf(error: unknown): string {
  const failure = storeErrorOf(error);
  if (failure) return STORE_FAILURE_TEXTS[failure.kind];
  const code = (error as { code?: unknown } | null)?.code;
  return `Its state or its storage could not be read${typeof code === 'string' && /^[A-Z_]{3,40}$/.test(code) ? ` (${code})` : ''}.`;
}

const hasCredentials = (site: Site): site is CredentialedSite => site.missingCredentials.length === 0;

async function compareSite(site: Site): Promise<SiteComparison> {
  const unread = (problem: string): SiteComparison => ({ site: site.id, channels: [], problem });
  if (!site.store) return unread('It has no storage.');
  if (!hasCredentials(site)) return unread(`Credentials not set: ${site.missingCredentials.join(', ')}.`);
  try {
    const state = stateOf(site);
    const store = openStoreToRead(site.store);
    const channels: ChannelComparison[] = [];
    for (const channel of CHANNELS) {
      const ref = await readChannelRef(store, channel);
      const bucket = ref ? { release: ref.site_release, generation: ref.generation } : null;
      channels.push({ channel, state: state[channel], bucket, verdict: verdictOf(state[channel], bucket) });
    }
    return { site: site.id, channels, problem: null };
  } catch (error) {
    return unread(problemOf(error));
  }
}

/** The entries of the sites in the server's database at a path. */
export function sitesIn(file: string): unknown[] {
  try {
    return readStoredSites(file);
  } catch {
    throw new DataBackupError(`The server's database of accounts and sites cannot be read (${file}).`);
  }
}

/** Every site of the server whose data folder this is, one after the other. */
export async function compareStorage(dataDir: string): Promise<SiteComparison[]> {
  const project = await readServerProject(dataDir, sitesIn);
  const compared: SiteComparison[] = [];
  for (const site of project.sites.values()) compared.push(await compareSite(site));
  return compared;
}
