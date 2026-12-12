// One drupal source session: connection check, discovery, page and media reads over core JSON:API
// (read-only GET through op.fetch only). Consistency is observed-current (DR-11): `changed` and the
// revision ID are a signal, not a guarantee (see members.ts, read-article.ts and read-media.ts).
// A node without a translation in a configured language creates no page there (JSON:API answers such a
// request with the default translation; the plugin drops it, never publishes a fallback copy).
import { randomUUID } from 'node:crypto';

import type { ConnectionResult, OperationContext, SessionContext, SourceSession } from 'foliwake/plugin-api';

import { asFailure, diag, mediaError, pageError, pageMissing } from './diagnostics.js';
import { document } from './documents.js';
import { SourceFailure, checkOperation } from './http.js';
import { parseNativeId } from './identity.js';
import { listBatch } from './list-items.js';
import { readArticle } from './read-article.js';
import { readList } from './read-list.js';
import { readMediaBytes } from './read-media.js';
import type { ScanState } from './scan-state.js';
import { bindingOf, type DrupalSettings } from './settings.js';
import { apiBase, type Site } from './site.js';

export { NORMALIZATION_VERSION } from './site.js';

/** Credential field names (environment-variable references in the source). */
export const CREDENTIALS = Object.freeze({ username: 'username', password: 'password' });

const BOTH_CREDENTIALS =
  'HTTP Basic needs both credentials: set both the "username" and the "password" references, ' +
  'or neither (anonymous reading of published content)';
const NO_REGISTER_SECRET = 'this engine cannot register runtime secrets (registerSecret), which HTTP Basic needs';
const NOT_CONFIGURED = "the item is not part of this source's configuration any more";

/**
 * Adds HTTP Basic to `headers` when credentials are set; returns why the session cannot be used, or null.
 * The encoded credentials are a value the engine does not know yet: they are registered before any use.
 */
function basicAuth(ctx: SessionContext, headers: Record<string, string>): SourceFailure | null {
  const user = ctx.credentials[CREDENTIALS.username] ?? '';
  const password = ctx.credentials[CREDENTIALS.password] ?? '';
  if (user === '' && password === '') return null;
  if (user === '' || password === '') return new SourceFailure('SOURCE_CONFIG_INVALID', BOTH_CREDENTIALS);
  if (typeof ctx.registerSecret !== 'function') return new SourceFailure('SOURCE_UNSUPPORTED', NO_REGISTER_SECRET);
  const token = Buffer.from(`${user}:${password}`, 'utf8').toString('base64');
  ctx.registerSecret(token);
  ctx.registerSecret(`Basic ${token}`);
  headers.authorization = `Basic ${token}`;
  return null;
}

/** checkConnection: one small article query per language. */
async function connectionCheck(
  site: Site,
  binding: string,
  usable: () => void,
  op: OperationContext,
): Promise<ConnectionResult> {
  const { settings } = site;
  const target = `${settings.baseUrl} (article; ${settings.languages.map((l) => l.langcode).join(', ')})`;
  try {
    usable();
    for (const lang of settings.languages) {
      const query = new URLSearchParams({
        'filter[status]': '1',
        'page[limit]': '1',
        'fields[node--article]': 'title,langcode',
      });
      const doc = await document(
        site,
        op,
        `${apiBase(site, lang)}/node/article?${query}`,
        `the ${lang.langcode} article list`,
      );
      if (!Array.isArray(doc.data)) {
        throw new SourceFailure('SOURCE_UNAVAILABLE', `the ${lang.langcode} article list is not a JSON:API collection`);
      }
    }
    return { ok: true, target, revision: null, binding, diagnostics: [] };
  } catch (error) {
    const failure = asFailure(error);
    const extra = { fix: failure.fix, retryable: failure.retryable };
    const diagnostic = diag(site.sourceId, failure.code, 'error', 'checkConnection', null, failure.message, extra);
    return { ok: false, target, revision: null, binding, diagnostics: [diagnostic] };
  }
}

export function createSession(settings: DrupalSettings, ctx: SessionContext): SourceSession {
  const binding = bindingOf(settings);
  const origin = new URL(settings.baseUrl).origin;
  const headers: Record<string, string> = { accept: 'application/vnd.api+json' };
  const unusable = basicAuth(ctx, headers);
  // `sourceId` is read from the context whenever a diagnostic names it, as before.
  const site: Site = {
    settings,
    get sourceId() {
      return ctx.sourceId;
    },
    headers,
    origin,
  };
  const scans = new Map<string, ScanState>();
  let closed = false;

  const usable = (): void => {
    if (closed) throw new SourceFailure('SOURCE_UNAVAILABLE', 'the session is closed');
    if (unusable) throw unusable;
  };

  return {
    async checkConnection(op) {
      return connectionCheck(site, binding, usable, op);
    },

    async beginScan(scope, op) {
      usable();
      checkOperation(op);
      const scanId = randomUUID();
      scans.set(scanId, { scope, members: new Map(), complete: false });
      return { scanId, consistency: 'observed-current', revision: null, binding };
    },

    async listItems(scanId, cursor, op) {
      usable();
      const scan = scans.get(scanId);
      if (!scan) throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'unknown scan');
      return listBatch(site, scan, cursor, op);
    },

    async readPage(request, op) {
      try {
        usable();
        const scan = scans.get(request.scanId);
        if (!scan || !scan.complete) {
          throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'readPage before the scan was listed completely');
        }
        const parsed = parseNativeId(site, request.nativeId);
        if (!parsed) return pageMissing(site.sourceId, request.nativeId, NOT_CONFIGURED);
        if (parsed.kind === 'list') return await readList(site, op, request, parsed.lang);
        return await readArticle(site, op, request, parsed.lang, parsed.uuid, scan);
      } catch (error) {
        // The same evaluation order as before: the item, then the failure, then the source ID.
        const nativeId = request.nativeId;
        const failure = asFailure(error);
        return pageError(site.sourceId, nativeId, failure);
      }
    },

    async readMedia(request, op) {
      try {
        usable();
        return await readMediaBytes(site, op, request);
      } catch (error) {
        // The same evaluation order as before: the failure, then the item, then the source ID.
        const failure = asFailure(error);
        const nativeId = request.nativeId;
        return mediaError(site.sourceId, nativeId, failure);
      }
    },

    async close() {
      closed = true;
      scans.clear();
    },
  };
}
