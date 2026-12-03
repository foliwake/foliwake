// Two items of one source that read as the same page path (a lesson folder copied with its `[key]`,
// two files a rule maps to one path) stay an error of the sync (CONTENT_PATH_DUPLICATE). What the
// author needs to pick the extra one is carried as data: every claimant's document path as the
// source shows it, its native ID (a Drive file ID), its modified time when the plugin reports it,
// and the page path, with a fix that says what to do. Rendering is left to the clients.
import type { PathClaimant, SourceDiagnostic } from './plugin-api.js';

const DUPLICATE = 'CONTENT_PATH_DUPLICATE';
const FIX = 'Delete or rename the extra file (or give one of them another path); the files above all claim this page path.';

/**
 * Adds `claimants` (and the fix) to every CONTENT_PATH_DUPLICATE diagnostic of `diagnostics`, in place.
 * `pages`: the built pages (document → path); `documents`: document → its native ID; `modifiedAt`:
 * native ID → the modified time the plugin listed (display only; absent when not reported).
 */
export function attachClaimants(
  diagnostics: SourceDiagnostic[],
  pages: ReadonlyArray<{ source: string; path: string | null }>,
  documents: ReadonlyMap<string, { nativeId: string }>,
  modifiedAt: ReadonlyMap<string, string>,
): void {
  if (!diagnostics.some((d) => d.code === DUPLICATE)) return;
  const byPath = new Map<string, PathClaimant[]>();
  const pathOf = new Map<string, string>(); // native ID → its page path
  for (const page of pages) {
    const nativeId = documents.get(page.source)?.nativeId;
    if (page.path === null || nativeId === undefined) continue;
    byPath.set(page.path, [...(byPath.get(page.path) ?? []), { document: page.source, nativeId, modifiedAt: modifiedAt.get(nativeId) ?? null, path: page.path }]);
    pathOf.set(nativeId, page.path);
  }
  for (let i = 0; i < diagnostics.length; i += 1) {
    const d = diagnostics[i];
    if (d.code !== DUPLICATE || d.nativeId === null) continue;
    const at = pathOf.get(d.nativeId);
    const claimants = at === undefined ? [] : (byPath.get(at) ?? []);
    if (claimants.length < 2) continue;
    diagnostics[i] = { ...d, claimants: [...claimants].sort((a, b) => ((a.document ?? '') < (b.document ?? '') ? -1 : 1)), fix: FIX };
  }
}
