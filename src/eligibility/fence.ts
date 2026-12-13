// The storage-move fence of the eligibility commands: each batch of writes runs inside the site's state lease,
// after the site's state binding is checked again there (src/sites/binding-guard.ts), as every writer of a
// site's storage does. A storage move that fenced the old storage meanwhile refuses the batch (SITE_STATE_CONFLICT)
// and nothing is written to the storage the site left. The lease is that fence only: the writes are create-only,
// content-addressed or keyed by an immutable release id, and their correctness does not depend on it.
import { guardStateBinding } from '../sites/binding-guard.js';
import type { CredentialedSite } from '../sites/config.js';
import { withStateLease } from '../sources/snapshots.js';

export function fencedWrites(site: CredentialedSite, label: string) {
  return <T>(writes: () => Promise<T>): Promise<T> =>
    withStateLease(
      site,
      label,
      () => new Date(),
      async () => {
        await guardStateBinding(site);
        return writes();
      },
    );
}
