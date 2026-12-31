// API types: the session. Re-exported by ../types.ts.

// ------------------------------------------------------------------ session

/** `GET /api/session`. */
export interface SessionState {
  authenticated: boolean;
  csrf?: string;
  /** The signed-in account. */
  email?: string;
  /** Whether the account may manage the whole installation (the configuration screens). */
  installation?: boolean;
  /** The version of the engine, as people read it. */
  engine?: string;
  /** Signed out: where to sign in; refused: why this account cannot use the dashboard. */
  signIn?: string;
  error?: string;
}
