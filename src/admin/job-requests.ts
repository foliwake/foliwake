// The bodies of the dashboard's preview and publish requests, checked before a job is started
// (src/admin/operations.ts starts it). Moved out of operations.ts unchanged.
import { isCodeReleaseId } from '../publish/code.js';
import type { ExpectedVersion } from '../publish/db.js';
import { ApiError } from './errors.js';

/** The code a branch host showed, when named. Absent means the reviewer looked at the plain preview host. */
function expectedCode(expect: object): { code?: string } {
  const code = (expect as { code?: unknown }).code;
  if (code === undefined) return {};
  if (!isCodeReleaseId(code)) {
    throw new ApiError(400, 'BAD_REQUEST', '`expect.code` must be the code release a branch host showed (cd_<hex>), as its X-Publish-Expect names it.');
  }
  return { code };
}

/** Validates the body of `POST …/publish`: `{ pages: string[], expect: { preview, sources?, code? }, useSelected?: string[] }`. */
export function publishRequest(body: Record<string, unknown>): { pages: string[]; expect: ExpectedVersion; useSelected: string[] } {
  const pages = body.pages;
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every((p) => typeof p === 'string' && p !== '')) {
    throw new ApiError(400, 'BAD_REQUEST', '`pages` must list the page IDs to publish (at least one). Only the selected pages are published.');
  }
  const expect = body.expect;
  if (expect === null || typeof expect !== 'object' || Array.isArray(expect) || typeof (expect as { preview?: unknown }).preview !== 'string' || !/^sr_[0-9a-f]{32}$/.test((expect as { preview: string }).preview)) {
    throw new ApiError(400, 'EXPECT_REQUIRED', 'Publishing from the dashboard needs the reviewed version: `expect.preview` (the preview release you reviewed) and `expect.sources` (its source snapshots). Review the preview first.');
  }
  const sources = (expect as { sources?: unknown }).sources;
  if (sources !== undefined && (sources === null || typeof sources !== 'object' || Array.isArray(sources) || !Object.values(sources).every((v) => v === null || typeof v === 'string'))) {
    throw new ApiError(400, 'BAD_REQUEST', '`expect.sources` must map source IDs to snapshot IDs (or null).');
  }
  const code = expectedCode(expect);
  // As `--use-selected`: publish the previously accepted snapshot of these sources although their latest sync failed (named explicitly).
  const useSelected = body.useSelected ?? [];
  if (!Array.isArray(useSelected) || !useSelected.every((s) => typeof s === 'string' && s !== '')) throw new ApiError(400, 'BAD_REQUEST', '`useSelected` must be a list of source IDs.');
  const reviewed: ExpectedVersion = {
    preview: (expect as { preview: string }).preview,
    ...(sources ? { sources: sources as Record<string, string | null> } : {}),
    ...code,
  };
  return { pages: [...new Set(pages as string[])], expect: reviewed, useSelected: [...new Set(useSelected as string[])] };
}

/**
 * Validates the body of `POST …/preview`: `{ pages?: string[] | null, syncFirst?: string[], scope?: 'site',
 * syncPages?: boolean }`. Without `scope`, a preview that syncs exactly one source first previews that source's
 * pages ("Sync & preview"); `scope: 'site'` previews every page ("Update preview"). `syncPages` ("Preview this
 * page", fast preview): the syncs first read only the items of `pages`, then those pages are previewed.
 */
export function previewRequest(body: Record<string, unknown>): { pages: string[] | null; syncFirst: string[]; scope: 'auto' | 'site'; syncPages: boolean } {
  const pages = body.pages ?? null;
  if (pages !== null && (!Array.isArray(pages) || pages.length === 0 || !pages.every((p) => typeof p === 'string' && p !== ''))) {
    throw new ApiError(400, 'BAD_REQUEST', '`pages` must be null (every valid page) or a non-empty list of page IDs.');
  }
  const syncFirst = body.syncFirst ?? [];
  if (!Array.isArray(syncFirst) || !syncFirst.every((s) => typeof s === 'string' && s !== '')) throw new ApiError(400, 'BAD_REQUEST', '`syncFirst` must be a list of source IDs.');
  if (body.scope !== undefined && body.scope !== 'site') throw new ApiError(400, 'BAD_REQUEST', '`scope` must be "site" when given.');
  if (body.syncPages !== undefined && (body.syncPages !== true || pages === null)) throw new ApiError(400, 'BAD_REQUEST', '`syncPages` must be true, with a list of `pages`.');
  return { pages: pages as string[] | null, syncFirst: [...new Set(syncFirst as string[])], scope: body.scope === 'site' ? 'site' : 'auto', syncPages: body.syncPages === true };
}
