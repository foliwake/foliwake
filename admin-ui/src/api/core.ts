// Core's procedures through the admin (`/api/rpc/*`, tRPC's HTTP wire) with the
// signed-in account's grant. Queries are GETs, mutations POSTs; both carry the
// session's CSRF header, which the admin requires of every core call.
import { ApiError, type AdminApi } from './client';
import type * as Media from './media-types';
import type { PageSelect, PagesFilter, PagesList, PagesSearch, PagesTree, SelectedChanges } from './pages-types';
import type { EngineStatus, RecoveryAnswer } from './recovery-types';
import type { AddressAnswer, ListQuery, RedirectCheck, RedirectList } from './redirects-types';
import type { RemovalExpect, RemovePlan, SourcesList } from './source-removal-types';
import type { StorageGraph, StorageGraphQuery } from './storage-graph-types';
import type { MoveStorageInput, MoveStoragePlan, MoveView, StorageMoveAnswer } from './storage-move-types';
import type { CheckStorageResult, CheckStorageTargetResult, StorageSummary, StorageTarget } from './storage-types';
import type { Trace } from './types';

export type Role = 'admin' | 'developer' | 'author';

export interface MembershipValue {
  role: Role;
  live: boolean;
  /** Null: every site of the organisation. */
  sites: string[] | null;
}

export interface Organization {
  id: string;
  name: string;
  membership: MembershipValue | null;
}

export interface Member extends MembershipValue {
  account: string;
  email: string;
  name: string | null;
  disabled: boolean;
  joinedAt: number;
}

export interface Invitation extends MembershipValue {
  id: string;
  email: string;
  invitedBy: string | null;
  createdAt: number;
  expiresAt: number;
  expired?: boolean;
}

export interface InvitationSent {
  invitation: Invitation;
  mailed: boolean;
  signIn: string;
}

export interface CliKey {
  id: string;
  name: string;
  client: string;
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
}

/** One long operation of core (`operations.list`, src/core/operations/schemas.ts): CLI, code deploy, release, roll back … */
export interface CoreOperation {
  id: string;
  kind: string;
  site: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  /** What it does now, in words ("rebuild: 120 of 900 pages"). */
  stage?: string;
  steps?: { name: string; state: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled' }[];
  /** A hint: its claim ran out, so it seems to have stopped (recovery/). Recovery decides under the site's locks. */
  abandoned?: true;
  cancellable: boolean;
  cancelRequested: boolean;
  error?: { code: string; message: string };
  startedAt: string;
  finishedAt?: string;
  /** When the long lists of this old operation were removed; the rest of it is as it was. */
  detailsRemovedAt?: string;
  /** Its trace, recorded only while the server exports traces. */
  trace?: Trace;
  /** What a finished operation that changes live answers (src/core/operation-result.ts). */
  result?: OperationResult;
  /** Its cache refresh after a live commit. */
  delivery?: { state: 'not_required' | 'pending' | 'done' | 'failed' | 'unknown'; reason?: string };
}

/** The part of an operation's result the dashboard reads. */
export interface OperationResult {
  state: string;
  code: string | null;
  message: string | null;
  siteRelease: string | null;
  generation: number | null;
  previousSiteRelease: string | null;
  /** What was found in the pages; absent from kinds that read none. */
  diagnostics?: OperationDiagnostic[];
}

export interface OperationDiagnostic {
  code: string;
  severity: 'error' | 'warning';
  file: string;
  line: number;
  message: string;
  fix: string | null;
}

/** What the caller may do on one site (`sites.access`, src/core/sites/access.ts): action → allowed. */
export interface SiteAccess {
  site: string;
  installation: boolean;
  role: Role | 'ci' | null;
  live: boolean;
  actions: Record<string, boolean>;
}

/** What a rollback would change on live now (`channels.rollbackChanges`, src/operations/rollback-changes.ts). */
export interface RollbackChanges {
  /** The live release it was compared with: the rollback's `expect.live`. */
  live: string;
  to: string;
  code: { changes: boolean; live: string; to: string };
  pages: RollbackPageChange[];
  /** The pages of their own live serves after it (absent from older servers). */
  pagesAfter?: number;
}

/** One page a rollback changes; `shared`: the header or footer of every page (absent from older servers). */
export interface RollbackPageChange {
  id: string;
  path: string;
  title: string | null;
  change: 'returns' | 'removed' | 'changed' | 'moved';
  livePath: string | null;
  shared?: 'header' | 'footer' | null;
}

/** Where a rollback goes: a release, or the one before a release (the live one before a publication). */
export type RollbackTarget = { to: string } | { before: string };

interface ResetHead {
  siteRelease: string;
  generation: number | null;
  codeRelease: string | null;
  sourceRevision: string | null;
}

/** What a reset of a site's storage would lose and do (`sites.resetStoragePlan`, src/core/sites/reset-storage-schema.ts). */
export interface ResetStoragePlan {
  site: string;
  confirm: string;
  live: ResetHead | null;
  preview: ResetHead | null;
  history: {
    publisherOperations: number;
    committedReleases: number;
    branchOperations: number;
    pageJournal: number;
  } | null;
  storage: { kind: 'local' | 's3'; prefix: string; objects: number; bytes: number; truncated: boolean } | null;
  storageProblem: { code: string; message: string } | null;
  unfinishedOperations: number;
  code: { rev: string | null; from: 'live' | 'head' | 'input' | 'earlier-reset' };
  sources: string[];
  steps: string[];
  resume: { done: string[]; startedAt: string; archive: string } | null;
}

/** A site's preview token (`sites.previewToken`, src/core/sites/preview-token.ts): shown to its admins, audited. */
export interface SitePreviewToken {
  site: string;
  username: 'preview';
  token: string;
  variable: string;
}

/** A source switched off or on (`sources.disable` / `sources.enable`, src/core/sources/enabled-schema.ts). */
export interface SourceEnabled {
  site: string;
  source: string;
  enabled: boolean;
  revision: string;
  unchanged: boolean;
  /** The snapshot preview and publish keep reading for this source; null: none was ever selected. */
  selected: string | null;
}

export interface Me {
  account: { id: string; email: string; name: string | null } | null;
  installation: boolean;
}

type CallKind = 'query' | 'mutation' | 'void';

interface TrpcError {
  message?: string;
  data?: {
    code?: string;
    coreError?: { code: string; message: string; fields?: { path: string; message: string }[] } | null;
  };
}

/** Core's field problems (`target.bucket` → why) as the dashboard's field map. */
function fieldsOf(error: TrpcError | undefined): Record<string, string> {
  const fields = error?.data?.coreError?.fields ?? [];
  return Object.fromEntries(fields.map((field) => [field.path, field.message]));
}

export class CoreClient {
  private readonly api: AdminApi;

  constructor(api: AdminApi) {
    this.api = api;
  }

  private async call<T>(kind: CallKind, path: string, input?: unknown, signal?: AbortSignal): Promise<T> {
    const query = kind === 'query' && input !== undefined ? `?input=${encodeURIComponent(JSON.stringify(input))}` : '';
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (kind !== 'query') headers['Content-Type'] = 'application/json';
    if (this.api.csrfToken) headers['X-Foliwake-CSRF'] = this.api.csrfToken;
    let response: Response;
    try {
      response = await fetch(`/api/rpc/${path}${query}`, {
        method: kind === 'query' ? 'GET' : 'POST',
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        ...(signal ? { signal } : {}),
        ...(kind !== 'query' ? { body: JSON.stringify(input ?? null) } : {}),
      });
    } catch {
      signal?.throwIfAborted();
      throw new ApiError(0, { code: 'NETWORK', message: 'The admin server could not be reached.' });
    }
    const parsed = (await response.json().catch(() => null)) as {
      result?: { data?: T };
      error?: TrpcError & { code?: string | number };
    } | null;
    if (!response.ok) {
      if (response.status === 401) this.api.onUnauthorized?.();
      const error = parsed?.error;
      // Admin refusals ({ error: { code, message } }) and core's (tRPC, with `data.coreError`).
      const code = error?.data?.coreError?.code ?? (typeof error?.code === 'string' ? error.code : error?.data?.code);
      const message = error?.data?.coreError?.message ?? error?.message ?? `Request failed (${response.status}).`;
      const fields = fieldsOf(error);
      throw new ApiError(response.status, { code: code ?? `HTTP_${response.status}`, message, fields });
    }
    signal?.throwIfAborted();
    const result = parsed?.result;
    // A void mutation can return an empty result object. All other procedures return an object or array.
    const missing = kind !== 'void' && (!result?.data || typeof result.data !== 'object');
    if (!result || typeof result !== 'object' || Array.isArray(result) || missing) {
      throw new ApiError(response.status, { code: 'INVALID_RESPONSE', message: 'The server response was unreadable.' });
    }
    return result.data as T;
  }

  me = () => this.call<Me>('query', 'account.me');
  organizations = () => this.call<Organization[]>('query', 'org.list');
  sites = () => this.call<{ sites: { id: string; org: string; binding?: string }[] }>('query', 'sites.list');
  members = (org: string) => this.call<Member[]>('query', 'org.members.list', { org });
  updateMember = (org: string, account: string, value: MembershipValue, expect: MembershipValue) =>
    this.call<Member>('mutation', 'org.members.update', { org, account, value, expect });
  removeMember = (org: string, account: string, expect: MembershipValue) =>
    this.call<void>('void', 'org.members.remove', { org, account, expect });
  invitations = (org: string) => this.call<Invitation[]>('query', 'org.invitations.list', { org });
  invite = (org: string, email: string, value: MembershipValue) =>
    this.call<InvitationSent>('mutation', 'org.invitations.create', { org, email, value });
  revokeInvitation = (org: string, invitation: string) =>
    this.call<void>('void', 'org.invitations.revoke', { org, invitation });
  resendInvitation = (org: string, invitation: string) =>
    this.call<InvitationSent>('mutation', 'org.invitations.resend', { org, invitation });
  keys = () => this.call<CliKey[]>('query', 'account.keys.list');
  revokeKey = (key: string) => this.call<void>('void', 'account.keys.revoke', { key });
  revokeAllKeys = () => this.call<{ revoked: number }>('mutation', 'account.keys.revokeAll');
  /** The site's recorded operations, newest first. */
  operations = (site: string, limit = 50) =>
    this.call<{ site: string; operations: CoreOperation[] }>('query', 'operations.list', { site, limit });
  /** One recorded operation of the site. */
  operation = (site: string, id: string) => this.call<CoreOperation>('query', 'operations.get', { site, id });
  /**
   * Settles what stopped halfway on the site, waiting `waitMs` for the cache updates still due. `liveWrites`: the
   * interrupted writes of live that were confirmed; with another one open it is refused and nothing is touched.
   */
  recover = (site: string, waitMs: number, liveWrites: string[]) =>
    this.call<RecoveryAnswer>('mutation', 'operations.recover', { site, waitMs, liveWrites });
  /** Live and the engine's own operations with their states, from the site's state database. */
  engineStatus = (site: string) => this.call<EngineStatus>('query', 'sites.status', { site, operations: 'all' });
  /** What a reset of the site's storage would lose and do; changes nothing (the installation's owner only). */
  resetStoragePlan = (site: string) => this.call<ResetStoragePlan>('query', 'sites.resetStoragePlan', { site });
  /** The site's preview token; each call is written to the audit (a mutation, so never cached). */
  previewToken = (site: string) => this.call<SitePreviewToken>('mutation', 'sites.previewToken', { site });
  /** Switches a source off (not synced, not fetched by a preview) or on again. */
  setSourceEnabled = (site: string, source: string, enabled: boolean) =>
    this.call<SourceEnabled>('mutation', enabled ? 'sources.enable' : 'sources.disable', { site, source });
  /** The sources taken out of the site for good (`retired`; absent: none). */
  sourcesList = (site: string) => this.call<SourcesList>('query', 'sources.list', { site });
  /** What taking a source out for good would do, or what is left of it. Changes nothing. */
  removeSourcePlan = (site: string, source: string) =>
    this.call<RemovePlan>('query', 'sources.removePlan', { site, source });
  /** One step of the removal; `expect` as the shown plan gave it. Answers the plan after it. */
  removeSource = (site: string, source: string, expect: RemovalExpect) =>
    this.call<RemovePlan>('mutation', 'sources.remove', { site, source, expect });
  /**
   * A preview of every page from what the sources have now, in place of `preview` (null: there is none) and of no other
   * one: refused, also right before it is committed, when the preview is another by then. Answers the operation.
   */
  previewEveryPage = (site: string, preview: string | null) =>
    this.call<CoreOperation>('mutation', 'channels.preview', { site, pages: null, expect: { preview } });
  /** What the signed-in account may do on the site, by the role table. */
  access = (site: string) => this.call<SiteAccess>('query', 'sites.access', { site });
  /** What making an earlier release live again would change on live now. Read-only. */
  rollbackChanges = (site: string, target: RollbackTarget) =>
    this.call<RollbackChanges>('query', 'channels.rollbackChanges', { site, ...target });
  /** Makes release `to` live again as a new release; refused when live is no longer `live`. Answers the operation. */
  rollback = (site: string, to: string, live: string) =>
    this.call<CoreOperation>('mutation', 'channels.rollback', { site, to, expect: { live } });
  /** Takes pages off live; refused when live is no longer `live`. Answers the operation. */
  unpublish = (site: string, pages: string[], live: string) =>
    this.call<CoreOperation>('mutation', 'channels.unpublish', { site, pages, expect: { live } });
  /** One folder of the site's pages: its subfolders with their counts and a page of its pages. */
  pagesTree = (site: string, path: string, preview: string | null, cursor?: string) =>
    this.call<PagesTree>('query', 'pages.tree', { site, path, preview, limit: 100, ...(cursor ? { cursor } : {}) });
  /** Every page in path order, 50 at a time; `filter` and `source` narrow it. */
  pagesList = (
    site: string,
    query: { preview: string | null; filter?: PagesFilter; source?: string; cursor?: string; limit?: number },
  ) => this.call<PagesList>('query', 'pages.list', { site, limit: 50, ...query });
  /** Pages whose title or path holds `q`, with the folders above them. */
  pagesSearch = (site: string, q: string, preview: string | null, source?: string) =>
    this.call<PagesSearch>('query', 'pages.search', { site, q, preview, limit: 50, ...(source ? { source } : {}) });
  /** What a publication of `select` from the reviewed `preview` would send. Read-only. */
  selectedChanges = (site: string, preview: string, select: PageSelect) =>
    this.call<SelectedChanges>('query', 'channels.changes', { site, preview, select });
  /** Accepts the reset of the site's storage; `confirm` is the site id typed again. Answers the operation. */
  resetStorage = (site: string, confirm: string) =>
    this.call<CoreOperation>('mutation', 'sites.resetStorage', { site, confirm });
  /** Where the site's releases are kept, how much, the last check and whether they can be moved now. */
  storageSummary = (site: string) => this.call<StorageSummary>('query', 'sites.storageSummary', { site });
  /** "Check now" of the site's own storage: writes, reads and deletes test files under `_probe/`, counts. */
  checkStorage = (site: string) => this.call<CheckStorageResult>('mutation', 'sites.checkStorage', { site });
  /** Checks storage the site could move to, step by step; key variables by name only. Moves nothing. */
  checkStorageTarget = (site: string, target: StorageTarget) =>
    this.call<CheckStorageTargetResult>('mutation', 'sites.checkStorageTarget', { site, target });
  /** What a move to `target` would copy, from where to where, and why it would be refused now. Reads only. */
  moveStoragePlan = (site: string, target: StorageTarget) =>
    this.call<MoveStoragePlan>('query', 'sites.moveStoragePlan', { site, target });
  /** Starts the move; `confirm` is the site id typed again, `expect.from` the plan's. Answers the operation. */
  moveStorage = (input: MoveStorageInput) => this.call<CoreOperation>('mutation', 'sites.moveStorage', input);
  /** The site's unfinished storage move, else its last one (null: never moved). */
  storageMove = (site: string) => this.call<StorageMoveAnswer>('query', 'sites.storageMove', { site });
  /** Stops the running move between files, before its switch. */
  stopStorageMove = (site: string, move: string) =>
    this.call<MoveView>('mutation', 'sites.stopStorageMove', { site, move });
  /** Runs a stopped or failed move again from where it was. Answers the operation. */
  resumeStorageMove = (site: string, move: string) =>
    this.call<CoreOperation>('mutation', 'sites.resumeStorageMove', { site, move });
  /** What a few pages use in storage. `signal` aborted: the server stops reading too. */
  storageGraph = ({ pages, at, ...query }: StorageGraphQuery, signal: AbortSignal) => {
    const input = { ...query, pages: pages.map((id) => ({ id })), ...(at === null ? {} : { at }) };
    return this.call<StorageGraph>('query', 'sites.storageGraph', input, signal);
  };
  /** The redirect tables in the source now, against the pages of a release: problems, 100 at a time. */
  redirectsCheck = (site: string, channel: 'live' | 'preview', cursor?: string, signal?: AbortSignal) =>
    this.call<RedirectCheck>('query', 'redirects.check', { site, channel, ...(cursor ? { cursor } : {}) }, signal);
  /** The redirect rows of a release, or what differs from live to the preview. */
  redirectsList = (site: string, query: ListQuery, signal?: AbortSignal) =>
    this.call<RedirectList>('query', 'redirects.list', { site, ...query }, signal);
  /** What addresses answer on a release. A POST, so that no address stands in a URL. */
  redirectsTry = (site: string, channel: 'live' | 'preview', addresses: string[]) =>
    this.call<{ answers: AddressAnswer[] }>('mutation', 'redirects.testBatch', { site, channel, addresses });
  /** A page of the site's pictures in path order; a folder includes its subfolders. */
  mediaList = (site: string, query: Media.MediaQuery) =>
    this.call<Media.MediaList>('query', 'media.list', { site, ...query });
  /** One picture with its versions, by its path, a former path or `~<id>`. */
  mediaItem = (site: string, item: string, signal?: AbortSignal) =>
    this.call<Media.MediaItem>('query', 'media.get', { site, item }, signal);
  /** The pages of the live site and of the preview that show a picture, with the version each shows. */
  mediaUses = (site: string, item: string) => this.call<Media.MediaUses>('query', 'media.uses', { site, item });
  /** The items that no page of the live site or of the preview shows. */
  mediaOnNoPage = (site: string, query: Media.NoPageQuery) =>
    this.call<Media.MediaOnNoPage>('query', 'media.unused', { site, ...query });
  mediaTree = (site: string, folder: string | null) =>
    this.call<Media.MediaTree>('query', 'media.tree', { site, ...(folder === null ? {} : { folder }) });
  mediaTags = (site: string) => this.call<Media.MediaTags>('query', 'media.tags', { site });
  /** What `media.create` would meet for at most 20 files. Writes nothing. */
  mediaCreatePlan = (site: string, files: { path: string; file: Media.StoredFile }[]) =>
    this.call<{ files: Media.PlannedFile[] }>('query', 'media.createPlan', { site, files });
  /** What became of a change whose answer was lost. */
  mediaRequest = (site: string, request: string) =>
    this.call<Media.MediaRequest>('query', 'media.request', { site, request });
  /** Sends one change of the catalog: `input` holds its request id, and is sent again unchanged after a lost answer. */
  changeMedia = (procedure: Media.ChangeProcedure, input: Media.ChangeInput) =>
    this.call<Media.MediaChange>('mutation', `media.${procedure}`, input);
}

/** A value as the server keeps it (sorted sites), to send back as `expect`. */
export const valueOf = (m: MembershipValue): MembershipValue => ({ role: m.role, live: m.live, sites: m.sites });
