// The authority over the whole installation, which its settings and what concerns every site of it need.
import type { Grant } from '../core/index.js';
import { ApiError } from './errors.js';

/** Refuses an account without it. */
export function requireInstallation({ installation }: Grant): void {
  if (installation) return;
  const message = 'This part of the dashboard manages the whole installation; this account has no authority over it.';
  throw new ApiError(403, 'INSTALLATION_REQUIRED', message);
}
