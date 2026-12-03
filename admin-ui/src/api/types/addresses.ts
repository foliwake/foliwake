// API types: writes and managed addresses. Re-exported by ../types.ts.

import type { Listeners, RawSiteConfig } from './project';

// ------------------------------------------------------------------ writes

// ------------------------------------------------------------------ managed addresses (src/sites/addresses.ts)

export interface AddressDefaults {
  liveDomain: string;
  previewDomain: string;
  scheme?: 'https' | 'http';
  /** Website history domain (release URLs); shown read-only here. */
  historyDomain?: string;
}

/** One site's effective addresses (src/sites/addresses.ts ResolvedSiteAddresses). */
export interface ResolvedAddresses {
  liveHosts: string[];
  previewBaseHost: string;
  liveUrl: string | null;
  previewUrl: string | null;
  branchHostDomain: string | null;
  mode: { live: 'managed' | 'custom'; preview: 'managed' | 'custom'; branch: 'managed' | 'custom' | 'off' };
  branchUrlPattern: string | null;
  /** `https://r-<release>--<site>.<historyDomain>`; null when not configured. */
  historyUrlPattern?: string | null;
}

export interface SiteAddresses extends ResolvedAddresses {
  branchUrlExample: string | null;
  remoteConfigExample: Record<string, unknown> | null;
}

export interface SiteImpact {
  id: string;
  before: ResolvedAddresses | null;
  after: ResolvedAddresses | null;
  changed: string[];
  overrides: string[];
}

/** `POST /api/addresses/preview`. */
export interface AddressPreviewRequest {
  addresses?: AddressDefaults | null;
  siteId?: string;
  site?: RawSiteConfig;
}

export interface AddressPreviewResponse extends ValidateResponse {
  addresses: AddressDefaults | null;
  sites: SiteImpact[];
  site: SiteAddresses | null;
}

/** `POST /api/config/validate` body. */
export interface ValidateRequest {
  /** The site being edited (absent for a new site). */
  siteId?: string;
  site?: RawSiteConfig;
  shared?: SharedSettings;
}

/** `POST /api/config/validate` response ("problems by field"). */
export interface ValidateResponse {
  valid: boolean;
  fields: Record<string, string>;
  /** Problems that do not belong to one field (e.g. overlaps with another site). */
  problems: string[];
}

export interface SharedSettings {
  listeners: Listeners;
  cache: { url: string };
}

/** One restart / regeneration requirement computed from the changed fields (§4). */
export interface RestartRequirement {
  /** e.g. "restart serve", "re-run cache:up", "next CLI command". */
  action: string;
  reason: string;
  command?: string;
}

/** Response of `POST /api/sites`, `PUT /api/sites/:id`, `PUT /api/project/shared`. */
export interface SaveResponse {
  revision: string;
  nextSteps: string[];
  restart: RestartRequirement[];
  /** `PUT /api/project/shared`: every affected site. */
  affectedSites?: string[];
  /** `PUT /api/project/addresses`: every site before/after. */
  impact?: SiteImpact[];
}
