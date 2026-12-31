// What the batch check of the upload routes is asked and answers (docs/contracts/files-api.md), for the server that
// writes it (batch.ts) and every client that reads it, the dashboard in a browser among them: types only.

/** What a file is uploaded for: the data files of sources, or an item of the media catalog. */
export type UploadPurpose = 'sources' | 'catalog';

/** Why a declared file is refused before any byte: a stable code and a plain message. */
export interface Refusal {
  code: string;
  message: string;
}

/** A file as a client declares it. */
export interface DeclaredUpload {
  sha256: string;
  bytes: number;
  ext: string;
}

/** Where the client sends a file: one PUT of the whole body, or the parts of a session. */
export type UploadAction =
  | { href: string; method: 'PUT' }
  | { href: string; partBytes: number; nextPart: number; parts: number; expiresAt: string };

/**
 * A large file that is stored and not accepted. `verifying`: its check runs here. `unverified`: nothing is claimed;
 * with a code, why: FILE_CHECK_BUSY (another file is being checked, ask the upload batch again after `retryAfter`) or
 * CHECK_UNFINISHED (the check here ended without a verdict).
 */
export type Unaccepted =
  { status: 'verifying'; retryAfter: number } | ({ status: 'unverified'; retryAfter?: number } & Partial<Refusal>);

export type ObjectAnswer =
  | { sha256: string; status: 'present' }
  | ({ sha256: string } & Unaccepted)
  | { sha256: string; status: 'missing'; upload: UploadAction }
  | { sha256: string; status: 'uploading'; retryAfter: number; progress: { received: number; parts: number } }
  | ({ sha256: string; status: 'refused' } & Refusal);

/** One object's answer in a `check` batch: what the store has; nothing begun. */
export type CheckAnswer =
  | { sha256: string; status: 'present' | 'missing' }
  | ({ sha256: string } & Unaccepted)
  | ({ sha256: string; status: 'refused' } & Refusal);
