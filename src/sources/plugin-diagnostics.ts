// What a plugin reports about a problem (plugin API v1, content-source-plugins.md §7): the error codes and the
// diagnostic shape. Moved out of plugin-api.ts, which re-exports them; declarations only.
import type { PathClaimant } from './plugin-path-claimant.js';
import type { Origin } from './plugin-api.js';

export type SourceErrorCode =
  | 'SOURCE_CONFIG_INVALID'
  | 'SOURCE_PLUGIN_UNAVAILABLE'
  | 'SOURCE_API_INCOMPATIBLE'
  | 'SOURCE_UNAUTHORIZED'
  | 'SOURCE_FORBIDDEN'
  | 'SOURCE_UNAVAILABLE'
  | 'SOURCE_RATE_LIMITED'
  | 'SOURCE_CHANGED'
  | 'SOURCE_UNSUPPORTED'
  | 'SOURCE_LIMIT_EXCEEDED'
  | 'SOURCE_CANCELLED'
  | 'SOURCE_INVALID_OUTPUT'
  | 'SOURCE_ITEM_MISSING';

export interface SourceDiagnostic {
  /** Existing content/media codes are kept as they are. */
  code: SourceErrorCode | string;
  severity: 'error' | 'warning';
  operation: 'validateConfig' | 'checkConnection' | 'scan' | 'list' | 'readPage' | 'readMedia' | 'sync';
  source: string;
  nativeId: string | null;
  origin: Origin | null;
  /** Safe: redacted, no raw provider bodies. */
  message: string;
  fix: string | null;
  retryable: boolean;
  /** Engine diagnostics about one page path that several items claim: every claimant (absent otherwise). */
  claimants?: PathClaimant[];
}
