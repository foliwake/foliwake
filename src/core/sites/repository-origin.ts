// After `sites.update` changed a site's `code.repository`: the server checkout's `origin` follows it
// (src/sites/repository.ts alignCheckoutOrigin), so the binding check passes and `code deploy --rev` can
// fetch. Without this a site created from a bundle without a repository stayed at CODE_REPOSITORY_MISMATCH
// until a new commit was pushed with `foliwake preview`. The update itself never fails because of it.
import type { JsonObject } from '../../sites/store/types.js';
import { alignCheckoutOrigin } from '../../sites/repository.js';
import { withCheckout } from '../code/checkout.js';
import type { CoreRuntime } from '../runtime.js';

export function repositoryOf(entry: JsonObject): string | null {
  const code = entry.code;
  if (!code || typeof code !== 'object') return null;
  const repository = (code as JsonObject).repository;
  return typeof repository === 'string' ? repository : null;
}

/**
 * Aligns the checkout's `origin` when the entry's repository changed to a new one; alone with the checkout, and with
 * the settings as they are then: of two changes at once, the last one stays whoever comes first.
 */
export async function followRepository(runtime: CoreRuntime, siteId: string, before: JsonObject, after: JsonObject) {
  const repository = repositoryOf(after);
  const previous = repositoryOf(before);
  if (repository === null || repository === previous) return;
  try {
    const site = await runtime.siteSettings(siteId);
    await withCheckout(site, async () => {
      const now = await runtime.freshSiteSettings(siteId);
      if (now === null || now.repository === null || now.codeRoot !== site.codeRoot) return;
      await alignCheckoutOrigin({ codeRoot: now.codeRoot, repository: now.repository, previous });
    });
  } catch (error) {
    runtime.logDetail(`the checkout's origin was not changed: ${String(error instanceof Error ? error.stack : error)}`);
  }
}
