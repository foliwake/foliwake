// `channels.changes` and `channels.publish` with `select`: the pages and folders the caller chose,
// resolved on the server against the preview it reviewed (src/core/pages/select.ts). The publication
// stores the pages they resolved to, so its retry answers the same list, and the publisher's own
// `expect.preview` guard still refuses it when the preview moved on before it runs.
import type { z } from 'zod';

import { openOperationTable } from '../operations/table.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { answersOf } from '../pages/answer.js';
import { isWithin } from '../pages/folders.js';
import type { PageRow } from '../pages/page-rows.js';
import type { Select } from '../pages/schemas.js';
import { resolveSelect, selectedRows } from '../pages/select.js';
import { type PagesView, readView } from '../pages/view.js';
import { type changesSchema, publishWork } from './schemas.js';

type Changes = z.output<typeof changesSchema>;
type PublishWork = z.output<typeof publishWork>;

const changeOf = (row: PageRow): 'new' | 'changed' => (row.status === 'new' ? 'new' : 'changed');

function liveOnlyIn(rows: readonly PageRow[], folders: readonly string[]): Changes['onlyLive'] {
  const inFolders = (row: PageRow) => folders.some((folder) => isWithin(row.path, folder));
  return rows.filter((row) => row.status === 'live-only' && inFolders(row)).map(({ id, path }) => ({ id, path }));
}

/** What a publication of `select` would change on live, and the pages it would send, from a view of the preview. */
export function changesIn(view: PagesView, site: CoreSite, input: { preview: string; select: Select }): Changes {
  const rows = selectedRows(view, input.select);
  return {
    preview: input.preview,
    live: view.live,
    pages: rows.filter((row) => row.publishable).map((row) => ({ id: row.id, path: row.path, change: changeOf(row) })),
    onlyLive: liveOnlyIn(view.rows, input.select.folders ?? []),
    selected: rows.map(answersOf(view, site)),
  };
}

export async function selectedChanges(
  runtime: CoreRuntime,
  site: CoreSite,
  input: { preview: string; select: Select },
): Promise<Changes> {
  return changesIn(await readView(runtime, site.id, input.preview), site, input);
}

/** The input an earlier request with this retry key stored, when it was a selection. */
async function earlierWork(runtime: CoreRuntime, site: CoreSite, idempotencyKey: string): Promise<PublishWork | null> {
  const table = await openOperationTable((await runtime.siteSettings(site.id)).dbPath);
  try {
    const earlier = table.byKey(site.id, 'publish', idempotencyKey);
    const parsed = earlier ? publishWork.safeParse(earlier.row.input) : null;
    return parsed?.success && parsed.data.selected ? parsed.data : null;
  } finally {
    table.close();
  }
}

/**
 * The input a publication of `select` stores: the pages it resolves to now. A retry of a request that was
 * accepted keeps the earlier input (live may have changed since, and with it what the selection resolves to).
 */
export async function selectedWork(
  runtime: CoreRuntime,
  site: CoreSite,
  request: { site: string; select: Select; expect: { preview: string } } & Pick<
    PublishWork,
    'includeRedirects' | 'acceptRedirectOmissions' | 'redirectReview' | 'collections'
  >,
  idempotencyKey: string | null,
): Promise<PublishWork> {
  const earlier = idempotencyKey === null ? null : await earlierWork(runtime, site, idempotencyKey);
  if (earlier) return earlier;
  const rows = resolveSelect(await readView(runtime, site.id, request.expect.preview), request.select);
  const selected = rows.map(({ id, path }) => ({ id, path }));
  const { select: _select, ...options } = request;
  return { ...options, pages: selected.map((page) => page.id), selected };
}
