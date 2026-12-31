import { parts, redirectLocation, redirectPath } from '@foliwake/release-formats/redirects';
import { isFragmentPage, type SiteChrome } from '@foliwake/release-formats/site-chrome';
import type {
  ContentReleaseRecord,
  SiteRefRecord,
  SiteReleaseRecord,
} from '@foliwake/versioned-repository/foliwake-records';
import { accessConfigOf, bearerTokenOf, emergencyRestriction, tokenAccepted } from './access.js';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { allowedRedirect, lookupRule } from './redirect-lookup.js';
import { PREFIX_SCHEMA } from '@foliwake/release-formats/redirect-object';
import { readShell } from './release-reads.js';
import { type Exchange, send } from './responses.js';

interface RedirectPage {
  siteRelease: SiteReleaseRecord;
  contentRelease: ContentReleaseRecord;
  codeRelease: { shell: string };
  shell?: { chrome?: SiteChrome | null };
}

/** Only a page miss reaches here. A hidden rule gets the very same response and cache treatment as no rule. */
export async function answerRedirect(
  state: HandlerState,
  exchange: Exchange,
  path: string,
  ref: SiteRefRecord,
  { siteRelease, contentRelease, codeRelease, shell }: RedirectPage,
  extraHeaders: Record<string, string> = {},
): Promise<boolean> {
  const { redirects, code_release } = siteRelease;
  if (redirects === undefined || !redirectPath(path)) return false;
  const cache = state.cacheTargets.get(exchange.res);
  if (cache && state.access) cache.retryWithToken = true;
  const { entries } = contentRelease;
  const broker = state.access?.redirect;
  const { req } = exchange;
  const rule = await (
    broker ? broker(ref.site_release, path, bearerTokenOf(req)) : lookupRule(state.redirectTables, redirects, path)
  ).catch(() => {
    throw new Unavailable('Could not verify redirects for the pinned release');
  });
  if (!rule && redirects.format !== PREFIX_SCHEMA) return false;
  // On a public listener with no token verifier, honour an explicit access file for redirects too.
  // Preview credentials already authorize the whole draft, including branch views.
  const authenticatedDraft = state.channel === 'preview' && state.authToken !== null;
  const config = authenticatedDraft ? null : await accessConfigOf(state, code_release);
  if (!rule) return false;
  let usedToken = false;
  const allowed = await allowedRedirect(path, rule, {
    config,
    denied: (address) => emergencyRestriction(state, address) === 'forbidden',
    token: async (address) => {
      if (!state.access) return !config;
      if (!(await tokenAccepted(state, req, address))) return false;
      usedToken = true;
      return true;
    },
  });
  if (!allowed) return false;
  const headers = { ...extraHeaders, 'Cache-Control': 'no-store', 'X-Site-Generation': String(ref.generation) };
  if (rule.destination !== null) {
    const target = parts(rule.destination).path;
    // Never chase a second rule. A branch's shell can hide a page the reviewed shell showed.
    if (!Object.hasOwn(entries, target)) return false;
    const actual =
      shell ?? (redirects.format === PREFIX_SCHEMA && (await readShell(state, code_release, codeRelease.shell)));
    if (actual && isFragmentPage(actual.chrome, entries, target)) return false;
  }
  if (usedToken) state.closedResponses.add(exchange.res);
  const location = rule.destination ? { Location: redirectLocation(rule.destination, req.url ?? '') } : {};
  send(state, exchange, rule.status, { ...headers, ...location }, '');
  return true;
}
