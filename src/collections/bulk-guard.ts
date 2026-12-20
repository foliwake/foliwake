// The bulk guard of "data updated" (structured-content.md §6.9): nothing rebuilds by itself, and a preview of more
// than 200 marked pages at once asks first. A person names the pages, or confirms the bulk preview.

/** The most marked pages one preview takes without a confirmation. */
export const BULK_MARKED_PAGES = 200;

/** Why a preview of `count` marked pages waits for a confirmation; null when it may run. */
export function bulkPreviewRefusal(count: number, confirmed: boolean): string | null {
  if (count <= BULK_MARKED_PAGES || confirmed) return null;
  return (
    `${count} pages are marked "data updated", more than ${BULK_MARKED_PAGES} at once. ` +
    'Confirm the bulk preview (--yes), or preview fewer pages by name.'
  );
}
