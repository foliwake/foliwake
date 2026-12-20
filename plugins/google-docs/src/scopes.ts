// The read-only Google OAuth scopes the connectors may request or accept: the constants, whether a grant
// covers a requested scope, and the check of a requested scope list (readOnlyScopes).

export const SCOPE_DOCUMENTS = 'https://www.googleapis.com/auth/documents.readonly';
export const SCOPE_DRIVE_METADATA = 'https://www.googleapis.com/auth/drive.metadata.readonly';
/** Read-only access to Drive file contents (files.get?alt=media); also covers the two scopes above. */
export const SCOPE_DRIVE_READONLY = 'https://www.googleapis.com/auth/drive.readonly';
/** Read-only access to Google Sheets (spreadsheets.get); requested only to read Sheets a site's collections name. */
export const SCOPE_SPREADSHEETS = 'https://www.googleapis.com/auth/spreadsheets.readonly';
/** The scopes this plugin requests: read-only, the narrowest that cover documents.get, files.get and files.list. */
export const SCOPES = Object.freeze([SCOPE_DOCUMENTS, SCOPE_DRIVE_METADATA]);
/** The scopes of its Sheets reads: the above and spreadsheets.readonly (narrowest for spreadsheets.get). */
export const SHEETS_SCOPES = Object.freeze([...SCOPES, SCOPE_SPREADSHEETS]);
/** Read-only scopes a refresh-token grant may carry (any other granted scope is refused). */
export const READ_ONLY_SCOPES = new Set([
  SCOPE_DOCUMENTS,
  SCOPE_DRIVE_METADATA,
  SCOPE_DRIVE_READONLY,
  SCOPE_SPREADSHEETS,
]);

/**
 * Whether the granted scopes cover the requested `scope` (drive.readonly covers every read-only
 * scope). A requested scope that is not one of the read-only scopes is never covered.
 */
export const covers = (granted: string[], scope: string): boolean =>
  READ_ONLY_SCOPES.has(scope) && (granted.includes(scope) || granted.includes(SCOPE_DRIVE_READONLY));

/** The TypeError message for a scope that is not one of READ_ONLY_SCOPES. */
function unsupportedScope(scope: unknown): string {
  const supported = [...READ_ONLY_SCOPES].join(', ');
  return `createTokenProvider: ${JSON.stringify(scope)} is not a supported read-only scope (${supported})`;
}

/**
 * The requested scopes, checked and copied: a non-empty list of distinct read-only scopes
 * (READ_ONLY_SCOPES). A frozen copy, so a caller cannot change it after the provider exists.
 * Throws a TypeError for anything else (a programming error, never a source condition).
 */
export function readOnlyScopes(scopes: unknown): readonly string[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new TypeError('createTokenProvider: scopes must be a non-empty array of read-only Google scopes');
  }
  const copy = [...scopes];
  for (const scope of copy) {
    if (typeof scope !== 'string' || !READ_ONLY_SCOPES.has(scope)) throw new TypeError(unsupportedScope(scope));
  }
  if (new Set(copy).size !== copy.length) throw new TypeError('createTokenProvider: scopes must not repeat');
  return Object.freeze(copy);
}
