// The signed-in account as the dashboard's frame shows it, from `GET /api/session`.
import type { SessionState } from './api/types';

export interface SignedInAccount {
  email: string;
  /** Whether it may manage the whole installation. */
  installation: boolean;
  /** The version of the engine that the server runs; empty: the server did not say. */
  engine: string;
}

export const NOBODY: SignedInAccount = { email: '', installation: false, engine: '' };

export const accountOf = ({ email = '', installation, engine = '' }: SessionState): SignedInAccount => ({
  email,
  installation: installation !== false,
  engine,
});
