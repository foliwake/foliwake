import type { RedirectSource } from '@foliwake/release-formats/site-config';
import { tableFormatOf } from '@foliwake/tabular-core';
import { merged, tableKey, type TableRequest } from '../collections/requests.js';
import { REDIRECT_COLUMNS } from './rows.js';

// Redirects get the isolated budget. A missing file or a failed column read can never fail the live pages.
export function addRedirectRequests(requests: TableRequest[], sources: RedirectSource[], sourceId: string) {
  for (const from of sources) {
    if (from.source !== sourceId) continue;
    const key = tableKey(from);
    const shared = requests.find((request) => request.key === key);
    if (shared) {
      // Only the second, isolated pass may add redirect columns to a live collection.
      shared.redirect = from;
      shared.waiting = merged(shared.waiting, REDIRECT_COLUMNS);
      continue;
    }
    const { path, tab } = from;
    requests.push({
      key,
      path,
      tab,
      format: tableFormatOf(path) ?? 'sheet',
      live: null,
      waiting: REDIRECT_COLUMNS,
      wanted: [],
      redirect: from,
    });
  }
  requests.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export function reservedRedirects(sources: readonly RedirectSource[], roots: readonly string[] | null) {
  const files = sources.filter(({ path }) => tableFormatOf(path) === 'csv');
  if (!roots) return files.map(({ path }) => path);
  return files.filter(({ source }) => roots.includes(source)).map(({ source, path }) => `${source}/${path}`);
}
