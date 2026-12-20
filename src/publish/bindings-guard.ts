// Publication of bound pages comes later (structured-content.md §6.7): until then a page with a
// binding can be previewed, and no operation makes it live. Checked before any upload of a live operation.
import { boundPages } from '../bindings/records.js';
import type { EntityBinder } from '../collections/entity-binder.js';
import { PublishError } from './errors.js';
import type { ContentEntry } from './records.js';

function refusal(pages: readonly string[]): PublishError {
  return new PublishError(
    'PUBLISH_BINDINGS_UNSUPPORTED',
    `These pages show entities of collections, and such pages cannot be published yet: ${pages.join(', ')}. ` +
      'They can be previewed. Publish the other pages on their own. Nothing was published.',
  );
}

/** Refuses live entries that have a binding (PUBLISH_BINDINGS_UNSUPPORTED); nothing else is checked. */
export function refuseBoundEntries(entries: Iterable<Pick<ContentEntry, 'page_id' | 'metadata'>>): void {
  const pages = boundPages(entries);
  if (pages.length > 0) throw refusal(pages);
}

/** The binder of a live preparation: a page that would be bound is refused before its binding or version is written. */
export function refusingBinder(): EntityBinder {
  return {
    bind: async (pageId) => {
      throw refusal([pageId]);
    },
  };
}
