// The settings of a site that do not depend on its configuration file's shape
// (src/sites/config.ts fills them in).
import type { ImageLoading, ImageResize } from '../media/resize.js';

/** The Cloudflare plan of a zone: it sets the documented rate limit of purges by tag. */
export type CloudflarePlan = 'free' | 'pro' | 'business' | 'enterprise';

/**
 * A site that names `cache.providers`. Varnish's settings stay in the top-level cache fields, where
 * the VCL setup reads them; this says whether it is listed, and holds Cloudflare's.
 */
export interface SeveralCaches {
  varnish: boolean;
  cloudflare: { zoneId: string | null; zoneIdEnv: string; token: string | null; tokenEnv: string; plan?: CloudflarePlan } | null;
  /** App subscribers (contract §8.7): told after the caches. Absent: none (sites read before they existed). */
  apps?: AppHookSettings[];
}

/** One `{provider: "app"}` entry: where its hook goes and the credential that signs it. */
export interface AppHookSettings {
  id: string;
  url: string;
  secretEnv: string;
}

/** Connection settings of one S3-compatible bucket (src/store/s3.ts). */
export interface StoreConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  timeoutMs: number;
}

/** What the publisher and its helpers read of a site. */
export interface PublishConfig {
  site: string;
  store: StoreConfig;
  stateDir: string;
  dbPath: string;
  mediaCacheDir: string;
  /** Who resizes images (site setting `media`, src/media/resize.ts). */
  imageResize: ImageResize;
  /** How browsers load content images (site setting `media.loading`, src/media/resize.ts). */
  imageLoading: ImageLoading;
  settleDelayMs: number;
  lockWaitMs: number;
  /** The ports a link to live and preview names: the public port of `foliwake server`, else the listeners'. */
  originPort: number;
  previewPort: number;
  previewToken: string | null;
  defaultBranch: string;
  rescanIntervalMs: number;
  /** `tokenEnv`: the environment variable a site configuration names for its purge token (null/absent: none named). */
  cache: { provider?: 'cloudflare'; plan?: CloudflarePlan; zoneId?: string | null; zoneIdEnv?: string; several?: SeveralCaches; url: string; port: number; tokenFile: string; token: string | null; tokenEnv?: string | null };
}
