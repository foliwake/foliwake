// API types: cDN providers. Re-exported by ../types.ts.

import type { CredentialRef } from './site';

// ------------------------------------------------------------------ CDN

export type CdnProviderId = 'none' | 'local-varnish' | 'cloudflare' | 'fastly' | 'akamai';

/** One site's Cloudflare settings as configured (variable names and set/missing only, never values). */
export type CloudflareSiteInspection =
  | { state: 'not-configured' }
  | {
      state: 'configured-not-verified';
      zoneId: CredentialRef | null;
      purgeToken: CredentialRef | null;
      plan: 'free' | 'pro' | 'business' | 'enterprise' | null;
    };

/** `GET /api/cdn-providers` entry (src/admin/cdn.ts). */
export interface CdnProvider {
  id: CdnProviderId;
  displayName: string;
  status: 'available' | 'unavailable';
  reason?: string;
  /** Local Varnish: inspection of the existing cache configuration. */
  inspection?: {
    cacheUrl: string;
    /**
     * Configured ≠ verified. A cache URL or a purge-token
     * variable name only means "configured". Absent in the fixture API.
     */
    state?: 'not-configured' | 'configured-not-verified' | 'verified' | 'check-failed';
    checkedAt?: string;
    /** Per-site Varnish purge-token variable status. */
    purgeTokens?: Record<string, CredentialRef | null>;
  };
  /** Cloudflare: what each site configures. Only the explicit check contacts Cloudflare. */
  cloudflare?: {
    state: 'not-configured' | 'configured-not-verified';
    sites: Record<string, CloudflareSiteInspection>;
  };
}

export interface CdnProvidersView {
  /** Which provider the existing configuration corresponds to (installation-wide). */
  current: CdnProviderId;
  providers: CdnProvider[];
  /** Providers with no adapter yet (named once, never offered). */
  planned?: Array<{ id: CdnProviderId; displayName: string }>;
  /** The caches each site's publications purge (more than one: a purger set). */
  sites?: Record<string, { caches: CdnProviderId[] }>;
}
