// Authentication is an adapter: it answers only «who is this browser». What
// that person may do is ours (src/accounts). The server's configuration
// chooses the adapter; nothing else depends on which one it is.

export interface Identity {
  /** The adapter that proved it: 'builtin', later 'clerk' or 'workos'. */
  provider: string;
  /** The provider's stable id of the person. Our link is provider + subject, never the e-mail. */
  subject: string;
  email: string;
  emailVerified: boolean;
}

export interface AuthenticationAdapter {
  readonly provider: string;
  /** Who the request is, or null. Creates nothing of ours. */
  identify(request: Request): Promise<Identity | null>;
  /**
   * Its own routes (sign-in, callbacks, sign-out) under its base path, or null when the path is
   * not its. `client` is the caller's address, for rate limits.
   */
  handle(request: Request, client: string): Promise<Response | null>;
  /** Where a browser signs in, returning to `returnTo` (a path on this server). */
  signInUrl(returnTo: string): string;
  /** Finishes what it has started (mail being sent), then releases its resources. */
  close(): Promise<void>;
}

/** What the configuration may name. */
export const ADAPTERS = ['builtin'] as const;

export type AdapterName = (typeof ADAPTERS)[number];
