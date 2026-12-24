// Typed client for the management API.
// Same-origin only: the cookie session travels automatically; every non-GET
// request carries the CSRF header from `GET /api/session` (§2). The browser
// never talks to S3/R2, a CMS or a CDN directly.

import type {
  AddressDefaults,
  AddressPreviewRequest,
  AddressPreviewResponse,
  ApiErrorBody,
  CdnProvidersView,
  CheckResult,
  CodeRolloutBranches,
  CodeRolloutView,
  ExpectedVersion,
  HistoryAt,
  HistoryAvailability,
  HistoryPage,
  HistoryPages,
  Job,
  // ---- named versions
  HistoryEntry,
  NamedVersion,
  NamedVersionsPage,
  NameResult,
  // ---- end named versions
  PageCompare,
  PageComparison,
  PluginRegistryView,
  ProjectView,
  RawSiteConfig,
  PendingView,
  ReleaseView,
  SaveResponse,
  SessionState,
  SharedSettings,
  SiteStatus,
  SiteView,
  SourceLink,
  StorageWriteResult,
  ValidateRequest,
  ValidateResponse,
  // ---- Worker B: drafts
  DraftCheckResponse,
  DraftFinalizeResponse,
  DraftStage,
  DraftSummary,
  DraftView,
  InitializeResult,
  SiteIdRules,
  // ---- end Worker B
} from './types';

export const CSRF_HEADER = 'X-Foliwake-CSRF';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: Record<string, string>;
  readonly currentRevision: string | undefined;
  /** 409 PREVIEW_CHANGED (compare): the preview release the server sees now. */
  readonly currentRelease: string | null | undefined;
  /** 409 NAME_CONFLICT: the version's name the server sees now (null: no name now; undefined: not sent). */
  readonly currentName: NamedVersion | null | undefined;

  constructor(status: number, body: ApiErrorBody['error'] | undefined) {
    super(body?.message ?? `Request failed (${status}).`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.code ?? (status === 0 ? 'NETWORK' : `HTTP_${status}`);
    this.fields = body?.fields ?? {};
    this.currentRevision = body?.currentRevision;
    this.currentRelease = (body as { currentRelease?: string | null } | undefined)?.currentRelease;
    this.currentName = this.code === 'NAME_CONFLICT' ? (body as { current?: NamedVersion | null } | undefined)?.current : undefined;
  }
}

type Method = 'GET' | 'POST' | 'PUT';

const enc = encodeURIComponent;

export class AdminApi {
  private csrf: string | null = null;
  /** Called on any 401 so the app can return to sign-in. */
  onUnauthorized: (() => void) | null = null;

  private async request<T>(method: Method, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET' && this.csrf) headers[CSRF_HEADER] = this.csrf;
    let response: Response;
    try {
      response = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        body: body === undefined ? null : JSON.stringify(body),
      });
    } catch {
      throw new ApiError(0, { code: 'NETWORK', message: 'The admin server could not be reached. Is `foliwake admin` still running?' });
    }
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    if (!response.ok) {
      if (response.status === 401 && path !== '/api/session') this.onUnauthorized?.();
      const error = (parsed as ApiErrorBody | undefined)?.error;
      throw new ApiError(response.status, error);
    }
    return parsed as T;
  }

  // -------------------------------------------------------------- session

  async session(): Promise<SessionState> {
    const state = await this.request<SessionState>('GET', '/api/session');
    this.csrf = state.authenticated && state.csrf ? state.csrf : null;
    return state;
  }

  /** For core calls (api/core.ts): the CSRF value of this session. */
  get csrfToken(): string | null { return this.csrf; }
  async logout(): Promise<void> {
    await this.request<void>('POST', '/api/logout');
    this.csrf = null;
  }

  // -------------------------------------------------------------- reads

  project(): Promise<ProjectView> {
    return this.request('GET', '/api/project');
  }

  plugins(): Promise<PluginRegistryView> {
    return this.request('GET', '/api/plugins');
  }

  cdnProviders(): Promise<CdnProvidersView> {
    return this.request('GET', '/api/cdn-providers');
  }

  site(id: string): Promise<SiteView> {
    return this.request('GET', `/api/sites/${enc(id)}`);
  }

  /** Reads the site's bucket (refs, release records). Only on explicit request; never on a timer. */
  siteStatus(id: string): Promise<SiteStatus> {
    return this.request('GET', `/api/sites/${enc(id)}/status`);
  }

  // -------------------------------------------------------------- checks

  /** Read-only `checkConnection` of one source. */
  checkSource(siteId: string, sourceId: string): Promise<CheckResult> {
    return this.request('POST', `/api/sites/${enc(siteId)}/sources/${enc(sourceId)}/check`);
  }

  /** Read-only repository binding verification. */
  checkRepository(siteId: string): Promise<CheckResult> {
    return this.request('POST', `/api/sites/${enc(siteId)}/checks/repository`);
  }

  /** Read-only: bucket reachable, binding, credentials present. Does not prove write capability. */
  checkStorageAccess(siteId: string): Promise<CheckResult> {
    return this.request('POST', `/api/sites/${enc(siteId)}/checks/storage-access`);
  }

  /** Read-only: the Cloudflare token and zone of this site (two GET requests; never purges). */
  checkCloudflare(siteId: string): Promise<CheckResult> {
    return this.request('POST', `/api/sites/${enc(siteId)}/checks/cdn-cloudflare`);
  }

  /** WRITES then deletes objects under `_probe/admin-<random>/` only. */
  checkStorageWrite(siteId: string): Promise<StorageWriteResult> {
    return this.request('POST', `/api/sites/${enc(siteId)}/checks/storage-write`);
  }

  // -------------------------------------------------------------- sync / preview / publish (jobs)

  /** Preview, live and the selected snapshots (reads the bucket; only on explicit request). */
  release(siteId: string): Promise<ReleaseView> {
    return this.request('GET', `/api/sites/${enc(siteId)}/release`);
  }

  /** Edits waiting in the sources (read-only; the server coalesces and caches it). `force`: «Check now». */
  pending(siteId: string, force = false): Promise<PendingView> {
    return this.request('GET', `/api/sites/${enc(siteId)}/pending${force ? '?force=1' : ''}`);
  }

  /** New code waiting in preview, what it changes, and the last Release or Roll back (reads the bucket). */
  codeRollout(siteId: string): Promise<CodeRolloutView> {
    return this.request('GET', `/api/sites/${enc(siteId)}/code-rollout`);
  }

  /** The branch previews the engine knows (reads the bucket once per branch; apart from the view above). */
  codeRolloutBranches(siteId: string): Promise<CodeRolloutBranches> {
    return this.request('GET', `/api/sites/${enc(siteId)}/code-rollout/branches`);
  }

  /** Releases the reviewed preview of new code: code and pages go live as one site release. */
  releaseCode(siteId: string, expect: { preview: string; code: string; live: string }): Promise<CodeRolloutView['run']> {
    return this.request('POST', `/api/sites/${enc(siteId)}/code-rollout/release`, { expect });
  }

  /** Makes `to` live again, code and pages as they were; refused when live is no longer `live`. */
  rollBack(siteId: string, to: string, live: string): Promise<CodeRolloutView['run']> {
    return this.request('POST', `/api/sites/${enc(siteId)}/code-rollout/rollback`, { to, expect: { live } });
  }

  /** Recent operations of this admin process (in memory); polled while one runs. */
  operations(siteId: string): Promise<{ operations: Job[] }> {
    return this.request('GET', `/api/sites/${enc(siteId)}/operations`);
  }

  /** Starts a sync (never changes preview or live); a running sync of the same source is returned instead. */
  syncSource(siteId: string, sourceId: string): Promise<{ job: Job; coalesced: boolean }> {
    return this.request('POST', `/api/sites/${enc(siteId)}/sources/${enc(sourceId)}/sync`);
  }

  /**
   * Starts a preview; `syncFirst` sources are synced first as separate operations (a failed sync stops before the
   * preview). `syncPages`: those syncs read only the items of `pages` («Update this page»).
   */
  preview(siteId: string, pages: string[] | null, syncFirst: string[] = [], scope?: 'site', syncPages = false): Promise<{ job: Job }> {
    return this.request('POST', `/api/sites/${enc(siteId)}/preview`, { pages, syncFirst, ...(scope ? { scope } : {}), ...(syncPages ? { syncPages } : {}) });
  }

  /** Publishes only `pages`, only if the reviewed version `expect` is still current. */
  publish(siteId: string, pages: string[], expect: ExpectedVersion, useSelected: string[] = []): Promise<{ job: Job }> {
    return this.request('POST', `/api/sites/${enc(siteId)}/publish`, { pages, expect, useSelected });
  }

  cancelOperation(siteId: string, jobId: string): Promise<Job> {
    return this.request('POST', `/api/sites/${enc(siteId)}/operations/${enc(jobId)}/cancel`);
  }

  // -------------------------------------------------------------- website history (read-only)

  /** Published versions of the site, newest first (the committed live chain). */
  history(siteId: string, cursor: string | null = null, limit = 20): Promise<HistoryPage> {
    const query = new URLSearchParams({ limit: String(limit), ...(cursor ? { cursor } : {}) });
    return this.request('GET', `/api/sites/${enc(siteId)}/history?${query}`);
  }

  /** The version live at `time` (ISO-8601 with an explicit offset). */
  historyAt(siteId: string, time: string): Promise<HistoryAt> {
    return this.request('GET', `/api/sites/${enc(siteId)}/history/at?time=${enc(time)}`);
  }

  /** Reads every object of one version and verifies it (explicit request only). */
  historyCheck(siteId: string, release: string): Promise<HistoryAvailability> {
    return this.request('POST', `/api/sites/${enc(siteId)}/history/${enc(release)}/check`);
  }

  /** A single-use (60 s) URL that opens this version, read-only, for this admin session. */
  historyOpen(siteId: string, release: string, timeZone: string): Promise<{ url: string }> {
    return this.request('POST', `/api/sites/${enc(siteId)}/history/${enc(release)}/open`, { timeZone });
  }

  // -------------------------------------------------------------- writes

  validate(request: ValidateRequest): Promise<ValidateResponse> {
    return this.request('POST', '/api/config/validate', request);
  }

  /** Add a site. `revision` is null when the config file does not exist yet (`--create`). */
  createSite(revision: string | null, site: RawSiteConfig): Promise<SaveResponse> {
    return this.request('POST', '/api/sites', { revision, site });
  }

  updateSite(id: string, revision: string, site: RawSiteConfig): Promise<SaveResponse> {
    return this.request('PUT', `/api/sites/${enc(id)}`, { revision, site });
  }

  updateShared(revision: string, shared: SharedSettings): Promise<SaveResponse> {
    return this.request('PUT', '/api/project/shared', { revision, ...shared });
  }

  /** Resolves a candidate (installation domains and/or one site draft); nothing is written. */
  previewAddresses(request: AddressPreviewRequest): Promise<AddressPreviewResponse> {
    return this.request('POST', '/api/addresses/preview', request);
  }

  /** Saves the installation domains (null removes them); `confirmImpact` is required when any site's addresses change. */
  updateAddresses(revision: string, addresses: AddressDefaults | null, confirmImpact: boolean): Promise<SaveResponse> {
    return this.request('PUT', '/api/project/addresses', { revision, addresses, confirmImpact });
  }

  // ---- named versions (src/history/names.ts): labels on published versions; writes only the names object
  historyNames(siteId: string, cursor: string | null = null, limit = 200): Promise<NamedVersionsPage> {
    const query = new URLSearchParams({ limit: String(limit), ...(cursor ? { cursor } : {}) });
    return this.request('GET', `/api/sites/${enc(siteId)}/history/names?${query}`);
  }

  /** One published version's history entry (500 HISTORY_UNAVAILABLE when its records cannot be read). */
  historyEntry(siteId: string, release: string): Promise<{ entry: HistoryEntry }> {
    return this.request('GET', `/api/sites/${enc(siteId)}/history/${enc(release)}`);
  }

  /** Gives or changes the name; `expectedRevision` null when the version has no name (409 NAME_CONFLICT otherwise). */
  historyName(siteId: string, release: string, name: string, expectedRevision: string | null): Promise<NameResult> {
    return this.request('PUT', `/api/sites/${enc(siteId)}/history/${enc(release)}/name`, { name, expectedRevision });
  }

  /** Removes the name only; the version stays in history. */
  historyRemoveName(siteId: string, release: string, expectedRevision: string): Promise<{ release: string; removed: boolean }> {
    return this.request('POST', `/api/sites/${enc(siteId)}/history/${enc(release)}/name/remove`, { expectedRevision });
  }
  // ---- end named versions

  // ---- Worker C: compare, source links, history pages

  /** The stored live and preview text of one page; `preview` pins the reviewed preview (409 PREVIEW_CHANGED otherwise). */
  comparePage(siteId: string, pageId: string, preview: string | null = null): Promise<PageComparison> {
    const query = preview ? `?${new URLSearchParams({ preview })}` : '';
    return this.request('GET', `/api/sites/${enc(siteId)}/pages/${enc(pageId)}/compare${query}`);
  }

  /** Where the page is edited (null url with a reason when no safe link exists). */
  sourceLink(siteId: string, pageId: string): Promise<SourceLink> {
    return this.request('GET', `/api/sites/${enc(siteId)}/pages/${enc(pageId)}/source-link`);
  }

  /** The pages of one published version, by path (to pick a start page when `/` is absent). */
  historyPages(siteId: string, release: string, cursor: string | null = null, limit = 100): Promise<HistoryPages> {
    const query = new URLSearchParams({ limit: String(limit), ...(cursor ? { cursor } : {}) });
    return this.request('GET', `/api/sites/${enc(siteId)}/history/${enc(release)}/pages?${query}`);
  }

  /** Like historyOpen, at a page of that version (400 BAD_PATH for a path that cannot be opened). */
  historyOpenAt(siteId: string, release: string, timeZone: string, path: string | null): Promise<{ url: string }> {
    return this.request('POST', `/api/sites/${enc(siteId)}/history/${enc(release)}/open`, path ? { timeZone, path } : { timeZone });
  }
  // ---- end Worker C
  // ---- Worker B: drafts (durable "Add site" setup; src/admin/drafts.ts)

  siteIdRules(): Promise<SiteIdRules> {
    return this.request('GET', '/api/site-id-rules');
  }

  drafts(): Promise<{ drafts: DraftSummary[] }> {
    return this.request('GET', '/api/drafts');
  }

  draft(id: string): Promise<DraftView> {
    return this.request('GET', `/api/drafts/${enc(id)}`);
  }

  createDraft(body: { name: string; stage: DraftStage; site: Record<string, unknown> }): Promise<DraftView> {
    return this.request('POST', '/api/drafts', body);
  }

  /** Revision-checked: a stale `revision` gets 409 DRAFT_CONFLICT with `currentRevision`. */
  updateDraft(id: string, revision: string, body: { name?: string; stage?: DraftStage; site?: Record<string, unknown> }): Promise<DraftView> {
    return this.request('PUT', `/api/drafts/${enc(id)}`, { revision, ...body });
  }

  /** Moves the draft aside (never deleted); a site it already created stays. */
  discardDraft(id: string, revision?: string): Promise<{ id: string; state: 'discarded'; siteId: string | null }> {
    return this.request('POST', `/api/drafts/${enc(id)}/discard`, revision ? { revision } : {});
  }

  completeDraft(id: string): Promise<{ id: string; state: 'completed'; siteId: string | null }> {
    return this.request('POST', `/api/drafts/${enc(id)}/complete`, {});
  }

  /** The server's rules for one setup stage (or `all`); writes nothing. */
  validateDraft(id: string, stage: DraftStage | 'all'): Promise<ValidateResponse> {
    return this.request('POST', `/api/drafts/${enc(id)}/validate`, { stage });
  }

  /** Read-only checks of the saved draft (no bucket creation, no write probe). */
  checkDraft(id: string, kind: 'repository' | 'storage-access' | { source: string }): Promise<DraftCheckResponse> {
    const path = typeof kind === 'string' ? kind : `source/${enc(kind.source)}`;
    return this.request('POST', `/api/drafts/${enc(id)}/checks/${path}`);
  }

  /** Adds the complete draft to the configuration (idempotent). */
  finalizeDraft(id: string, revision: string, configRevision: string | null): Promise<DraftFinalizeResponse> {
    return this.request('POST', `/api/drafts/${enc(id)}/finalize`, { revision, configRevision });
  }

  /** Starts the created site's normal preview operation and records its job in the draft. */
  prepareDraftPreview(id: string): Promise<{ job: Job; draft: DraftView }> {
    return this.request('POST', `/api/drafts/${enc(id)}/preview`, {});
  }

  /** "Prepare storage": initializes the site in its EXISTING bucket (never created); zero live pages. */
  initializeSite(siteId: string): Promise<InitializeResult> {
    return this.request('POST', `/api/sites/${enc(siteId)}/initialize`);
  }

  operation(siteId: string, jobId: string): Promise<Job> {
    return this.request('GET', `/api/sites/${enc(siteId)}/operations/${enc(jobId)}`);
  }
  // ---- end Worker B
}
