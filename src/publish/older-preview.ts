// A page that differs from its reviewed entry only because an earlier engine wrote that entry: the author changed
// nothing.
import { PublishError } from './errors.js';
import type { ContentEntry } from './records.js';

/** Whether the entry has a page image without its sizes, as engines from before `image_srcset` wrote it. */
const lacksImageSizes = ({ metadata }: ContentEntry): boolean =>
  metadata.image !== undefined && metadata.image_srcset === undefined;

/** Refuses a page of an unchanged source whose reviewed entry has no sizes of its page image yet. */
export function refuseOlderPreview(publishing: ContentEntry, reviewed: ContentEntry, preview: string): void {
  const isSameSource = publishing.source_digest === reviewed.source_digest;
  if (!isSameSource || !lacksImageSizes(reviewed) || lacksImageSizes(publishing)) return;
  throw new PublishError(
    'PUBLISH_PREVIEW_CHANGED',
    `Page "${publishing.page_id}" in the reviewed preview ${preview} was prepared by an earlier version of Foliwake, ` +
      'which did not record the sizes of its page image. Its source did not change. ' +
      'Preview it again, review it, then publish. Nothing was published.',
  );
}
