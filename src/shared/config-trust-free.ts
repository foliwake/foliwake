// Project configurations that need no `config trust`. Trust
// exists because a configuration decides where credentials from the environment are sent. A file that
// names no credential variable and no address beyond this computer sends nothing anywhere, so a command
// may use it unasked: a minimal project file (`foliwake create`, a local project entry) is such a file.
// Any doubt means trust is needed: an unreadable file, invalid JSON, a server's own settings, any key
// ending in `Env`, source `credentials`, any `storage` (without key names it gets FOLIWAKE_S3_*), a source
// other than a local Markdown folder (it may use stored credentials), or any address that is not a local
// folder or a loopback host.
import { readFileSync } from 'node:fs';

import { isLoopbackHost } from '@foliwake/release-formats/hosts';

/** Keys that name a credential variable: accessKeyEnv, previewTokenEnv, purgeTokenEnv, zoneIdEnv … */
const CREDENTIAL_KEY = /Env$/;
/** Keys that send credentials (`storage` uses FOLIWAKE_S3_* when it names none) or make a file a server's. */
const NEVER_FREE_KEYS = new Set(['storage', 'credentials', 'provisioning', 'siteStore', 'addresses']);
/** The one source plugin that reads only this computer. */
const LOCAL_PLUGIN = 'local-markdown';
/** A value with a URL scheme (`https://…`, `file:///…`, `ssh://…`). */
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
/** A Git address in scp form (`git@host:owner/repo.git`). */
const SCP_ADDRESS = /^[^\s/@]+@[^\s/:]+:/;

/** True for a value that addresses nothing beyond this computer. */
function localValue(text: string): boolean {
  if (SCP_ADDRESS.test(text)) return false;
  if (!SCHEME.test(text)) return true;
  try {
    const url = new URL(text);
    if (url.protocol === 'file:') return url.host === '';
    return (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHost(url.host);
  } catch {
    return false;
  }
}

/** True when nothing in `value` (a parsed JSON value) names a credential or a non-local address. */
function sendsNothing(value: unknown): boolean {
  if (typeof value === 'string') return localValue(value);
  if (Array.isArray(value)) return value.every(sendsNothing);
  if (value === null || typeof value !== 'object') return true;
  return Object.entries(value).every(([key, inner]) => {
    if (CREDENTIAL_KEY.test(key) || NEVER_FREE_KEYS.has(key)) return false;
    if (key === 'plugin' && inner !== LOCAL_PLUGIN) return false;
    return sendsNothing(inner);
  });
}

/** True when the file at `file` names no credential variable and no address beyond this computer. */
export function needsNoTrust(file: string): boolean {
  try {
    return sendsNothing(JSON.parse(readFileSync(file, 'utf8')) as unknown);
  } catch {
    return false;
  }
}
