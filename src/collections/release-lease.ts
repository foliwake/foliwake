import { guardStateBinding } from '../sites/binding-guard.js';
import type { CredentialedSite } from '../sites/config.js';
import { withStateLease } from '../sources/state-lease.js';

/** The collection release writer and storage moves share the site's lease and binding fence. */
export function withCollectionReleaseWrite<Result>(site: CredentialedSite, write: () => Promise<Result>) {
  return withStateLease(
    site,
    'collection release',
    () => new Date(),
    async () => {
      await guardStateBinding(site);
      return write();
    },
  );
}
