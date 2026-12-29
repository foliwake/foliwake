import type { RedirectSource } from '@foliwake/release-formats/site-config';
import { waitingCode } from '../collections/code-configs.js';
import { readCodeSiteConfig } from '../publish/code-artifact.js';
import type { CodeReleaseId } from '../publish/records.js';
import type { Store } from '../store/types.js';

/** A sync must still reserve live inputs when a migration changes the file, tab or source. */
export async function syncRedirects(
  store: Pick<Store, 'get'>,
  live: { codeRelease?: string; redirects?: RedirectSource[] },
  prepared: RedirectSource[] = [],
) {
  const redirects = [...(live.redirects ?? []), ...prepared];
  if (!redirects.length) return {};
  if (live.codeRelease) {
    try {
      const pending = await waitingCode(store, live.codeRelease as CodeReleaseId);
      if (pending) redirects.push(...((await readCodeSiteConfig(store, pending)).redirects ?? []));
    } catch {
      // Waiting code cannot stop live. Preview will report any table that was not acquired.
    }
  }
  return { redirects };
}
