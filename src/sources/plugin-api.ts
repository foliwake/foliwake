// Content-source plugin API v1, as a plugin package imports it (`foliwake/plugin-api`).
//
// The declarations live in the types-only workspace package @foliwake/plugin-api (packages/plugin-api), the one
// readable home of the plugin interface; this entry re-exports them and adds the few runtime values a plugin may
// import. A plugin never depends on engine internals. Every returned value is checked again by validate.ts.
import type { PluginApiVersion } from '@foliwake/plugin-api';

export type * from '@foliwake/plugin-api';

export const PLUGIN_API_VERSION: PluginApiVersion = 1;

/**
 * The engine's default wait (ms) when a throttling response, or a
 * `reportRateLimit` call, gives no waiting time. The engine uses exactly
 * this value (single source of truth).
 */
export const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;

/**
 * The largest `retryAfterMs` `reportRateLimit` accepts (9,999,999,999 s —
 * the longest Retry-After delta the engine treats as well-formed). Larger or
 * non-finite values are refused with a TypeError; valid values are never
 * shortened.
 */
export const MAX_REPORTED_RETRY_AFTER_MS = 9_999_999_999 * 1000;
