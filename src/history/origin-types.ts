// Types of the historical origin (origin.ts): the site configuration, the service options, the
// availability and page-list results, a history problem, and the per-site state the service keeps.

import type { BoundedMap } from '@foliwake/origin/bounded-map';
import type { RawReader } from '@foliwake/versioned-repository/foliwake-records';

import { sha256Hex } from '../shared/canonical.js';
import type { CodeReleaseRecord, ContentReleaseRecord, SiteReleaseRecord } from '../publish/records.js';
import type { Store } from '../store/types.js';
import { CODE_ASSET_TYPES } from '@foliwake/release-formats/code-files';
import type { HistoryEntry, OperationLookup, SiteHistory } from './chain.js';

export const CONTENT_TYPES: Readonly<Partial<Record<string, string>>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  ...CODE_ASSET_TYPES, // every font and image type a code release may hold (shared/code-files.ts)
};

/** One site whose published history is browsable. */
export interface HistorySiteConfig {
  id: string;
  /** Identity of the configuration (e.g. the storage target): a change rebuilds the site's caches. */
  key?: string | null;
  store: Pick<Store, 'get' | 'head' | 'getStream'>;
  /** The site's own live host names: absolute links to them stay in history. */
  liveHosts: readonly string[];
  /** "Open current website" target (an origin URL), or null when none is configured. */
  liveUrl?: string | null;
  /** The publisher's state database (go-live times, actors); read-only. */
  dbPath?: string | null;
  /** Test hook: replaces the state database lookup. */
  lookup?: OperationLookup;
}

/** Resolves a site ID to its current history configuration (null: not a history site). */
export type SiteResolver = (siteId: string) => Promise<HistorySiteConfig | null> | HistorySiteConfig | null;

export interface HistoryServiceOptions {
  /** Fixed sites, or a resolver consulted per request (the admin re-reads its configuration). */
  sites: readonly HistorySiteConfig[] | SiteResolver;
  /**
   * Public base URL of a release's history host (the address resolver's
   * historyUrlOf, for a hosted domain behind a proxy); default: this
   * listener's own http://<host>:<port>.
   */
  publicUrl?: ((siteId: string, release: string) => string | null) | null;
  /** Base domain of history hosts (default history.localhost). */
  domain?: string;
  /** The admin session check (history access is derived from an admin session). */
  adminAlive: (adminSession: string) => boolean | Promise<boolean>;
  /** Admin dashboard origin for "Back to history" (e.g. http://127.0.0.1:8099), or null. */
  adminOrigin?: string | null;
  /** https deployment: Secure cookie and https URLs. */
  scheme?: 'http' | 'https';
  now?: () => number;
  log?: (text: string) => unknown;
}

/** Availability of one release (design note §7). */
export interface Availability {
  state: 'available' | 'partially_unavailable' | 'unavailable';
  checkedAt: string;
  objects: number;
  problems: Array<{ object: string; problem: 'missing' | 'corrupt' | 'unreadable' }>;
}

export const HISTORY_PAGES_DEFAULT = 100;
export const HISTORY_PAGES_MAX = 200;

/** One page of a version's page list (HistoryService.pages). */
export interface HistoryPages {
  entries: Array<{ path: string; title: string | null; openable: boolean }>;
  /** Cursor of the next page of the list, or null at its end. */
  next: string | null;
  total: number;
  /** The version has a page at `/`. */
  hasRoot: boolean;
}

export class HistoryProblem extends Error {
  constructor(
    readonly status: number,
    readonly kind: string,
    message: string,
  ) {
    super(message);
  }
}

export interface SiteState {
  config: HistorySiteConfig;
  key: string | null;
  history: SiteHistory;
  /** Raw reads of this site's store (one GET per call, no cache of its own; R3 P6a). */
  reader: RawReader;
  hosts: Set<string>;
  /** Release records and what is read with them, by key; counted by the memory they hold. */
  records: BoundedMap<unknown>;
}

export interface ReleaseView {
  entry: HistoryEntry;
  sr: SiteReleaseRecord;
  cr: ContentReleaseRecord;
  cd: CodeReleaseRecord;
}

/** `media/<sha256 hex>.<ext>`: the name is the SHA-256 of the bytes (src/media/index.ts). */
export function mediaMatches(key: string, bytes: Buffer): boolean {
  const match = /^media\/([0-9a-f]{64})\.[a-z0-9]+$/.exec(key);
  return !!match && sha256Hex(bytes) === match[1];
}
