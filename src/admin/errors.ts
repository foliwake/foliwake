// Errors of the admin API.
// Every refusal is an ApiError; the server turns it into
// `{ "error": { code, message, fields?, … } }` with its HTTP status.

/** Extra members of an error body besides code and message. */
export interface ApiErrorExtra {
  fields?: Record<string, string>;
  currentRevision?: string | null;
  problems?: string[];
  /** IMPACT_NOT_CONFIRMED: every site's addresses before/after (src/admin/addresses.ts). */
  impact?: unknown[];
  /** PREVIEW_CHANGED (src/admin/compare.ts): the preview release the bucket names now (null: none). */
  currentRelease?: string | null;
}

export class ApiError extends Error {
  declare readonly status: number;
  declare readonly code: string;
  declare readonly extra: ApiErrorExtra;

  constructor(status: number, code: string, message: string, extra: ApiErrorExtra = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
