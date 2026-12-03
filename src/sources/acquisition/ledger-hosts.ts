// Host families and the ledger's location (ledger.ts).
import os from 'node:os';
import path from 'node:path';

import type { Env } from '@foliwake/release-formats/brand';

/**
 * Host families: Foliwake's documented, conservative v1 policy (not an exact
 * model of any provider's quotas). A host belongs to a family when it equals
 * a listed domain or ends with "." + that domain (DNS-label boundary: a host
 * "evilgithub.com" is NOT in the github family).
 */
export const HOST_FAMILIES: ReadonlyArray<{ domain: string; family: string }> = Object.freeze([
  { domain: 'github.com', family: 'github' },
  { domain: 'githubusercontent.com', family: 'github' },
  { domain: 'gitlab.com', family: 'gitlab.com' },
  { domain: 'googleapis.com', family: 'google-api' },
  { domain: 'googleusercontent.com', family: 'google-content' },
]);

/** The family of a host; any other host (and port) is its own family. */
export function hostFamily(hostname: string, port = ''): string {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  for (const { domain, family } of HOST_FAMILIES) if (host === domain || host.endsWith(`.${domain}`)) return family;
  return `host:${host}${port && port !== '443' && port !== '80' ? `:${port}` : ''}`;
}

// ---------------------------------------------------------------- location (GAQ-4)

/**
 * Default ledger directory, one per OS user: $XDG_STATE_HOME/foliwake, else
 * ~/.local/state/foliwake (Linux and others), ~/Library/Application
 * Support/foliwake (macOS). FOLIWAKE_HOST_LEDGER_DIR overrides it
 * (provisional name, see the step-2 handoff).
 */
export function defaultLedgerDir(env: Env = process.env): string {
  const override = env.FOLIWAKE_HOST_LEDGER_DIR;
  if (override) return path.resolve(override);
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'foliwake');
  const xdg = env.XDG_STATE_HOME;
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.local', 'state'), 'foliwake');
}
