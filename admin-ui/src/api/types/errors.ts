// API types: errors the API answers with. Re-exported by ../types.ts.

// ------------------------------------------------------------------ errors

/** §3: every error body. */
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    /** Field path → message. The path syntax is assumed to be `storage.bucket`, `sources.<sourceId>.settings.<name>`. */
    fields?: Record<string, string>;
    /** §4: present on 409 CONFIG_CONFLICT. */
    currentRevision?: string;
  };
}

/** Error codes the UI handles specially; any other code is shown with its message. */
export type KnownErrorCode =
  | 'CONFIG_CONFLICT'
  | 'FIELD_BOUND'
  | 'SOURCE_PLUGIN_UNAVAILABLE'
  | 'SOURCE_OPERATOR_ONLY'
  | 'SOURCE_REMOVAL_CLI_ONLY'
  | 'SOURCE_BOUND_ID_REMOVED'
  | 'SOURCE_BOUND_PLUGIN_CHANGED'
  | 'SITE_UNKNOWN'
  | 'CONFIG_INVALID';
