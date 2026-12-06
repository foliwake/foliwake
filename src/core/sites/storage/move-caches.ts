// The last step of a storage move: every configured cache of the site drops the site's HTML (Varnish BAN by
// the site's tag, Cloudflare purge by tag; app subscribers are told with `kind: storage_move`). The bytes
// are the same in the new storage, so this is a safety step: a cache that cannot be reached is a warning,
// not a failed move. Answers each cache's kind and whether it answered; never its address or a key.
import { cachePurger } from '../../../cdn/purger.js';
import { diagnosticOf } from '../../../operations/storage-move/provider-answer.js';
import type { CacheResult } from '../../../operations/storage-move/run-types.js';
import type { HookRelease, Purger } from '../../../publish/index.js';
import type { CredentialedSite, Site } from '../../../sites/config.js';

const KINDS: readonly CacheResult['target'][] = ['varnish', 'cloudflare', 'app'];

const targetOf = (purger: Purger): CacheResult['target'] => KINDS.find((kind) => kind === purger.kind) ?? 'varnish';

function moveRelease(moveId: string): HookRelease {
  return { generation: 0, siteRelease: null, codeRelease: null, operation: { id: moveId, kind: 'storage_move' } };
}

async function purgeOne(purger: Purger, site: string, moveId: string, log: (line: string) => void) {
  const release = purger.kind === 'app' ? { release: moveRelease(moveId) } : {};
  try {
    await purger.purge({ site, urls: [], allHtml: true, phase: 'final', ...release });
    return { target: targetOf(purger), ok: true };
  } catch (error) {
    log(`storage move ${moveId}: cache refresh failed: ${diagnosticOf(targetOf(purger), error)}`);
    return { target: targetOf(purger), ok: false };
  }
}

type PurgerOf = (site: CredentialedSite) => Promise<Purger | null>;

/**
 * Refreshes every cache of the site, one after the other. The log gets fixed fields only (the cache's kind,
 * the error's kind and status): a cache's error text may quote its address or a token.
 */
export async function refreshSiteCaches(
  site: Site,
  moveId: string,
  log: (line: string) => void,
  purgerOf: PurgerOf = cachePurger,
) {
  const purger = await purgerOf(site as CredentialedSite).catch((error: unknown) => {
    log(`storage move ${moveId}: the caches could not be opened: ${diagnosticOf('caches', error)}`);
    return undefined;
  });
  if (purger === undefined) return [{ target: 'varnish', ok: false }] satisfies CacheResult[];
  if (purger === null) return [];
  const results: CacheResult[] = [];
  for (const member of purger.members ?? [purger]) results.push(await purgeOne(member, site.id, moveId, log));
  return results;
}
