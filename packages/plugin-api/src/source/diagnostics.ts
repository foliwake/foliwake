// What a plugin reports about a problem (contract §7): the error codes and the diagnostic shape,
// and the items an engine diagnostic lists when several of them claim one page path.
import type { Origin } from './locations.js';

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
  operation:
    | 'validateConfig'
    | 'checkConnection'
    | 'scan'
    | 'list'
    | 'readPage'
    | 'readMedia'
    | 'readTableFile'
    | 'readTable'
    | 'sync';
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

/** One item that claims a page path, as the source shows it. */
export interface PathClaimant {
  /** Source-relative document path (as in the source, e.g. the Drive folder path), or null when unknown. */
  document: string | null;
  nativeId: string;
  /** ItemDescriptor.modifiedAt, or null when the plugin does not report it. */
  modifiedAt: string | null;
  /** The page path it claims. */
  path: string;
}
