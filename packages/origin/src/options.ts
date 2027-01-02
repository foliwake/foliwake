// The public option and server types of the origin, and its default log sink.
import type http from 'node:http';
import type https from 'node:https';

import type { Channel } from '@foliwake/versioned-repository/foliwake-records';
import type { HeadResult, Store, StreamResult } from '@foliwake/versioned-repository/store';
import type { CompiledGlob } from '@foliwake/release-formats/query';
import type { DiscoverySite } from '@foliwake/release-formats/discovery';
import type { ReadLimits } from './read-limits.js';
import type { ReaderGrantVerifier } from './reader-grant.js';
import type { ReaderProvider } from './reader-provider.js';
import type { ResponseCache } from './response-cache.js';
import type { SliceSize } from './slices.js';

/** PEM certificate and key: serve HTTPS. */
export interface TlsOptions {
  cert: string | Buffer;
  key: string | Buffer;
}

/** An origin listener (HTTP, or HTTPS with `tls`). */
export type OriginServer = http.Server | https.Server;

// Log sink of the origin (stderr by default).
export type Log = (text: string) => unknown;

export const logToStderr: Log = (text) => process.stderr.write(text + '\n');

/**
 * Live access control (publish/access.ts): the release's rules decide which paths are open; a closed
 * path needs a service token that `verifyToken` accepts. Without this option the origin serves every
 * path, as it always has.
 */
export interface AccessControl {
  /** Broker-backed delivery receives one authorized result, never the table. */
  redirectReady?: () => Promise<boolean | number>;
  redirect?: import('./redirect-lookup.js').RedirectLookup;
  verifyToken(token: string, claim: { site: string; path: string }): Promise<boolean>;
  /**
   * Emergency restrictions, set outside any release so that no rollback can undo them: matching paths
   * answer 403 for everyone, tokens included, and for committed code and media too. Globs as compiled by
   * compileGlob (publish/query.ts).
   */
  emergencyDeny?: readonly CompiledGlob[];
}

/**
 * Reads of code and media that the origin never holds whole in memory, on either channel (a store's adapter
 * may: the filesystem store reads a whole object for a stream). With this option an
 * asset is streamed: HEAD reads no bytes, its ETag comes from the digest already on record, and one byte
 * range is honoured. Without it, an asset is read whole and Range is ignored, as it always has been.
 * storeAssetStreams() makes them of a store that has head and getStream.
 */
export interface AssetStreams {
  head(key: string): Promise<HeadResult>;
  open(key: string, range?: string): Promise<StreamResult>;
}

/** Single-site origin (createOrigin/startOrigin). */
export interface OriginOptions {
  store: Pick<Store, 'get' | 'getStream' | 'readBounded'>;
  site?: string;
  channel?: Channel;
  /** Preview only: require HTTP Basic credentials preview:<token>. */
  authToken?: string | null;
  tls?: TlsOptions | null;
  /** Preview only: branch served on plain 127.0.0.1/localhost hosts. */
  defaultBranch?: string;
  /** Live only. */
  access?: AccessControl | null;
  /** Live only. */
  responseCache?: ResponseCache | null;
  /**
   * Live only: says which readers get the full version of a page with closed blocks (reader-access.ts). Null or absent:
   * nobody does. Not with a responseCache, whose answers every reader gets.
   */
  readers?: ReaderProvider | null;
  /**
   * Live only: checks the grants with which application servers ask for the full version of a page
   * (createReaderGrantVerifier). Null or absent: the header X-Foliwake-Grant means nothing. Not with a responseCache.
   */
  readerGrants?: ReaderGrantVerifier | null;
  /** Both channels. */
  assetStreams?: AssetStreams | null;
  /** A runtime that drops Content-Length from a streamed body (the Worker) gets it in X-Stream-Length. */
  streamLengthHeader?: boolean;
  /** Live only. Without it the caches have the bounds of a server (bounded-map.ts), and no object is too large. */
  readLimits?: ReadLimits | null;
  /**
   * Live only: an indexed file that is sent in parts only is also offered in slices of this size, which every cache
   * may keep (releases-delivery.md §8.6.9). Null or absent: no slice route and no offer.
   */
  slices?: SliceSize | null;
  /** Live only: the site's public address (`https://www.example.com`); pages link their canonical address. */
  liveUrl?: string | null;
  /** The public addresses `/.well-known/foliwake.json` names (discovery.ts); absent: only the live address. */
  discovery?: SiteDiscoveryFacts | null;
  log?: Log;
}

/** What a site's discovery document names besides the site and the contracts (origins, null: none). */
export type SiteDiscoveryFacts = Partial<Omit<DiscoverySite, 'site'>>;

export interface StartOriginOptions extends OriginOptions {
  port: number;
  host?: string;
}

/**
 * One site of a multi-site listener (startSitesOrigin). The CLI builds it from
 * a resolved Site; every field is checked at run time.
 */
export interface OriginSite {
  id: string;
  store: Pick<Store, 'get' | 'getStream' | 'readBounded'>;
  liveHosts?: string[];
  previewBaseHost?: string | null;
  /** Preview listener only. */
  authToken?: string | null;
  defaultBranch?: string;
  /** When set, site.json must name it (or name no storage target). */
  storageTarget?: string | null;
  /** Named in the bind error for a missing preview token. */
  previewTokenEnv?: string | null;
  /**
   * Preview listener: also serve this site's branches on `<name>--<id>.<domain>`
   * (hosted frontend branch previews; src/branches/names.ts). Explicit opt-in.
   */
  branchHostDomain?: string | null;
  /**
   * The host label of the site's organisation: `<name>--<id>--<org>.<domain>` selects its
   * branches too (the two-part form stays an alias). Absent: only the two-part form.
   */
  org?: string | null;
  /** Live listener only. */
  access?: AccessControl | null;
  /** Live listener only. */
  responseCache?: ResponseCache | null;
  /** Live listener only: who gets the full version of the site's pages with closed blocks (OriginOptions). */
  readers?: ReaderProvider | null;
  /** Live listener only: checks the grants for the site's pages with closed blocks (OriginOptions). */
  readerGrants?: ReaderGrantVerifier | null;
  /** Both listeners: code and media streamed, one byte range honoured (AssetStreams). */
  assetStreams?: AssetStreams | null;
  /** Live listener only: large indexed files are also offered in slices of this size (OriginOptions). */
  slices?: SliceSize | null;
  /** Live listener only: the site's public address; pages link their canonical address under it. */
  liveUrl?: string | null;
  /** Both listeners: the public addresses of the site's discovery document. */
  discovery?: SiteDiscoveryFacts | null;
}

/** createSitesOrigin() input. */
export interface SitesOriginOptions {
  channel?: Channel;
  tls?: TlsOptions | null;
  sites: OriginSite[];
  log?: Log;
  /** An empty list is served (every host 404) instead of refused: sites that come from a database. */
  allowNoSites?: boolean;
}

export interface StartSitesOriginOptions extends SitesOriginOptions {
  port: number;
  host?: string;
}

/**
 * A multi-site listener; verifyBindings() is its start-up check, replaceSites() swaps the served
 * list without a restart (it throws, and serves the list as it was, when the routing or bind rules
 * refuse it); checkSites() applies those rules only, so several listeners can be checked before any changes.
 */
export type SitesOrigin = OriginServer & {
  verifyBindings(): Promise<void>;
  checkSites(sites: OriginSite[]): void;
  replaceSites(sites: OriginSite[]): void;
  /** The site a request with this Host header is routed to (the listener's own rules), or null. */
  siteOf(hostHeader: unknown): string | null;
  /**
   * Whether the preview router sends this Host header to a branch host (`<label>.<base>` or
   * `<name>--<site>.<domain>`), where the code a branch selects runs; false on the live channel.
   */
  branchHostOf(hostHeader: unknown): boolean;
};
