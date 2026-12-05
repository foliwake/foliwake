// The selection of Pages and the preview it belongs to (the rules of ticking are in select-rules.ts).
// Pure: test/admin-ui/page-selection.test.js runs it in node.

/**
 * A new preview (this tab's or another's) clears the ticked pages; the screen says so only
 * when a selection or a confirmation was shown for an earlier preview. The first read is not a change.
 */
export function previewChanged(before: string | null, previewRelease: string | null, hadSelection: boolean): boolean {
  return before !== null && previewRelease !== null && before !== previewRelease && hadSelection;
}
