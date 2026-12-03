// Binding gate: a site whose site.json could not be read is not
// served until it can be read and names this site. Other sites are unaffected.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';

import { type Channel, propertyOf } from '@foliwake/versioned-repository/foliwake-records';
import type { GetResult } from '@foliwake/versioned-repository/store';
import { SiteBindingMismatchError } from './errors.js';
import type { Log, OriginSite } from './options.js';
import type { RouteEntry } from './site-routes.js';

/** The preview rules of a response written before any handler runs. */
export function withPreviewNoStore(channel: Channel, headers: OutgoingHttpHeaders): OutgoingHttpHeaders {
  if (channel !== 'preview') return headers;
  return Object.assign(headers, { 'Cache-Control': 'no-store, private', 'X-Robots-Tag': 'noindex' });
}

function parseBinding(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

function bindingProblem(site: OriginSite, binding: unknown): string | null {
  if (!binding) return 'site.json in its bucket is not valid JSON';
  const boundSite = propertyOf(binding, 'site');
  if (boundSite !== site.id) return `its bucket is bound to site ${JSON.stringify(boundSite)}`;
  const boundStorageTarget = propertyOf(binding, 'storage_target');
  if (site.storageTarget && boundStorageTarget && boundStorageTarget !== site.storageTarget) {
    return `its bucket is bound to storage target ${boundStorageTarget}, not ${site.storageTarget}`;
  }
  return null;
}

export async function verifyBinding(
  entry: RouteEntry,
  log: Log,
  { startup = false }: { startup?: boolean } = {},
): Promise<boolean> {
  const { site } = entry;
  let result: GetResult;
  try {
    result = await site.store.get('site.json');
  } catch (error) {
    const when = startup ? ' at start-up' : '';
    log(`[site ${site.id}] cannot read site.json${when}: ${propertyOf(error, 'message')}; serving 503 until it can be verified`);
    return false;
  }
  if (result.status === 'ok') {
    const problem = bindingProblem(site, parseBinding(result.body));
    if (problem) {
      entry.binding.state = 'refused';
      if (startup) throw new SiteBindingMismatchError(`Site ${site.id}: ${problem}; refusing to serve it.`);
      log(`[site ${site.id}] ${problem}; refusing to serve it`);
      return false;
    }
  }
  // A matching binding, or none yet (a store no site context bound, e.g. a bare publisher): deliverable.
  entry.binding.state = 'verified';
  return true;
}

/** Whether the site may be served now; otherwise the request has been answered 503. */
export async function passBindingGate(
  entry: RouteEntry,
  channel: Channel,
  log: Log,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { binding } = entry;
  if (binding.state === 'verified') return true;
  if (binding.state === 'pending') {
    // Concurrent requests share one check; a store that recovers is checked again by a later request.
    binding.checking ??= verifyBinding(entry, log).finally(() => {
      binding.checking = null;
    });
    if (await binding.checking) return true;
  }
  const headers = withPreviewNoStore(channel, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Retry-After': '30',
    'X-Content-Type-Options': 'nosniff',
    'X-Foliwake-Site': entry.site.id,
  });
  res.writeHead(503, headers);
  res.end(req.method === 'HEAD' ? undefined : 'Site temporarily unavailable\n');
  return false;
}
