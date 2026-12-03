// The types of the credential resolver (./provider.ts) and its backends.
export type CredentialSource = 'env' | 'file';

/** What may be shown about a credential: never its value, nor its length. */
export interface CredentialFacts {
  set: boolean;
  /** Where the value comes from; null when it is not set. */
  source: CredentialSource | null;
  /** When the stored value was written (file backend only). */
  updatedAt?: string;
  /** Who wrote it (file backend only). */
  by?: string;
}

/** Which credential an operation needs: the site it acts for (Cloud resolves per organisation) and the name. */
export interface CredentialRef {
  site: string;
  name: string;
}

export interface CredentialProvider {
  /** The value, or null when no backend has one. */
  resolve(ref: CredentialRef): Promise<string | null>;
  describe(name: string): Promise<CredentialFacts>;
  /** Stores a value in the writable backend; the environment is read-only. */
  set(name: string, value: string, options: { by: string }): Promise<{ updatedAt: string }>;
  /** Removes the stored value; false when there was none. */
  remove(name: string): Promise<boolean>;
  /** Names that have a stored value (the environment is never listed). */
  storedNames(): Promise<string[]>;
  /** Whether `set` can store values here. */
  writable(): boolean;
}

/** One place a value may come from. */
export interface CredentialBackend {
  source: CredentialSource;
  read(name: string): Promise<{ value: string; updatedAt?: string; by?: string } | null>;
}

export class CredentialStoreError extends Error {
  constructor(
    readonly code: 'CREDENTIALS_NOT_WRITABLE' | 'CREDENTIAL_STORE_FAILED',
    message: string,
  ) {
    super(message);
  }
}
