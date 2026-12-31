// Durable setup drafts of the admin dashboard ("Add site" as one continuous
// journey).
//
// A draft is an INCOMPLETE site entry that is not part of the configuration
// file: it lives in its own file `<draftsDir>/<draftId>.json`
// (schema `admin-setup-draft/1`) next to — never inside — the configuration.
// Only `finalize` turns a draft into a runtime site, through the existing
// `createNewSite` (same validation, same WriteLock, same revision check).
//
// - IDs `dr_<32 hex>`; the revision is `sha256:` of the record's canonical
//   content (sorted keys, without the revision itself).
// - Writes: temp file (0600) + fsync + rename, after re-reading the file and
//   comparing its revision; serialized per draft in this process and across
//   admin processes (WriteLock on the draft file). PUT carries the revision
//   the tab loaded: a stale one gets 409 DRAFT_CONFLICT {currentRevision}.
// - Credentials: references only. Every credential field must be an
//   environment-variable NAME (the loader's ENV_NAME rule); anything else is
//   refused (422 DRAFT_INVALID) and never written, echoed or logged. URLs with
//   user information are refused too.
// - Checks (B2): built from a candidate site via validateCandidate with
//   neutral placeholders for the stages not under test, then the EXISTING
//   check implementations (source connection, repository binding, read-only
//   storage access). No bucket creation, no storage-write probe. A result is
//   stored with the digest of the connection fields it tested; editing those
//   fields removes it.
// - Operations in flight (checks, preview, storage preparation) are recorded
//   in the draft with this process's instance ID; after a restart they are
//   reported as interrupted — never as succeeded.
// - Discard / complete move the file aside (`discarded/`, `completed/`); a
//   draft is never deleted by the dashboard.
import { randomBytes } from 'node:crypto';
import { rename } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Env } from '@foliwake/release-formats/brand';
import type { Site } from '../sites/config.js';
import { type JsonObject, isObject } from './config-file.js';
import { ApiError } from './errors.js';
import type { Initializations, InitializeResult } from './initialize.js';
import { type Job, type Operations, previewRequest } from './operations.js';
import { SourceChecks, registryOf } from './sources.js';
import { type SaveResponse, type WriteContext, WriteLock, readProjectSnapshot } from './writes.js';
import { createNewSite } from './new-site.js';
import { DraftFiles, conflict, syncDirectory } from './drafts-files.js';
import { type DraftCheckFacts, validateDraftStages } from './drafts-checks.js';
import { type DraftSteps, checkDraft, trackDraftInitialize } from './drafts-operations.js';
import { STAGE_FIELDS, cleanName, cleanStage, sanitizeDraftSite } from './drafts-input.js';
import {
  type CheckKey,
  type DraftRecord,
  type DraftView,
  type LastOperation,
  type StoredCheck,
  type StoredOperation,
  DRAFT_SCHEMA,
  connectionDigest,
  draftRevision,
  settledOperation,
} from './drafts-record.js';

export {
  type CheckKey,
  type DraftRecord,
  type DraftStage,
  type DraftView,
  type LastOperation,
  type OperationKind,
  type StoredCheck,
  DRAFT_ID,
  DRAFT_SCHEMA,
  DRAFT_STAGES,
  draftRevision,
} from './drafts-record.js';
export { sanitizeDraftSite } from './drafts-input.js';

const MAX_DRAFTS = 200;

/** Default drafts directory: `<configDir>/.<configBasename>.admin-drafts/`. */
export const defaultDraftsDir = (configFile: string): string => path.join(path.dirname(configFile), `.${path.basename(configFile)}.admin-drafts`);

// ---------------------------------------------------------------- store

export interface SetupDraftsOptions {
  dir: string;
  ctx: WriteContext;
  /** The configuration's WriteLock (finalize writes the configuration). */
  configLock: WriteLock;
  env: Env;
  checkTimeoutMs: number;
  operations: Operations;
  initializations: Initializations;
  /** A configured, resolvable runtime site (404/422 otherwise). */
  resolvedSite: (siteId: string) => Promise<Site>;
}

export class SetupDrafts {
  /** This admin process: operations recorded by another instance were interrupted. */
  readonly instance = randomBytes(8).toString('hex');
  readonly dir: string;
  readonly #o: SetupDraftsOptions;
  readonly #files: DraftFiles;
  /** Separate from the sites' SourceChecks, so a draft result never shows up on a configured site. */
  readonly #sourceChecks = new SourceChecks();

  constructor(options: SetupDraftsOptions) {
    this.#o = options;
    this.dir = options.dir;
    this.#files = new DraftFiles(options.dir);
  }

  // ------------------------------------------------------------ files

  #file(id: string): string {
    return this.#files.file(id);
  }

  #ensureDir(sub?: string): Promise<string> {
    return this.#files.ensureDir(sub);
  }

  #locked<T>(id: string, work: () => Promise<T>): Promise<T> {
    return this.#files.locked(id, work);
  }

  #read(id: string): Promise<DraftRecord> {
    return this.#files.read(id);
  }

  #write(record: DraftRecord, expected: string | null): Promise<string> {
    return this.#files.write(record, expected);
  }

  #ids(): Promise<string[]> {
    return this.#files.ids();
  }

  // ------------------------------------------------------------ operations in flight

  #settled(record: DraftRecord): { operation: StoredOperation | null; last: LastOperation | null } {
    return settledOperation(record, this.instance, this.#o.operations);
  }

  #settle(record: DraftRecord): void {
    const { operation, last } = this.#settled(record);
    record.operation = operation;
    record.lastOperation = last;
  }

  view(record: DraftRecord): DraftView {
    const { operation, last } = this.#settled(record);
    return {
      ...structuredClone(record),
      revision: draftRevision(record),
      operation: operation ? { kind: operation.kind, startedAt: operation.startedAt, ...(operation.siteId ? { siteId: operation.siteId } : {}), ...(operation.jobId ? { jobId: operation.jobId } : {}), state: 'running' } : null,
      lastOperation: last,
    };
  }

  // ------------------------------------------------------------ API

  /** `/api/drafts…` routes: [status, payload]. `rest` is the path after `/api/drafts`. */
  async api({ method, rest, body }: { method: string; rest: string; body: JsonObject }): Promise<[number, unknown]> {
    if (rest === '' && method === 'GET') return [200, await this.list()];
    if (rest === '' && method === 'POST') return [201, await this.create(body)];
    const match = /^\/([^/]+)(\/.*)?$/.exec(rest);
    if (!match) throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
    const id = safeDecode(match[1] ?? '');
    const sub = match[2] ?? '';
    if (sub === '' && method === 'GET') return [200, this.view(await this.#read(id))];
    if (sub === '' && method === 'PUT') return [200, await this.update(id, body)];
    if (method !== 'POST') throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
    if (sub === '/discard') return [200, await this.#moveAside(id, 'discarded', body)];
    if (sub === '/complete') return [200, await this.#moveAside(id, 'completed', body)];
    if (sub === '/validate') return [200, await this.validate(id, body)];
    if (sub === '/finalize') return [200, await this.finalize(id, body)];
    if (sub === '/preview') return [202, await this.preview(id, body)];
    const check = /^\/checks\/(?:source\/([^/]+)|(repository|storage-access))$/.exec(sub);
    if (check) return [200, await this.check(id, check[1] !== undefined ? `source:${safeDecode(check[1])}` : (check[2] as CheckKey))];
    throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
  }

  async list(): Promise<{ drafts: Array<Pick<DraftView, 'id' | 'name' | 'stage' | 'createdAt' | 'updatedAt' | 'finalized' | 'operation' | 'lastOperation' | 'revision'> & { siteId: string | null }> }> {
    const drafts = [];
    for (const id of await this.#ids()) {
      let record: DraftRecord;
      try {
        record = await this.#read(id);
      } catch {
        continue; // an unreadable file is left as it is (GET /api/drafts/:id reports it)
      }
      const v = this.view(record);
      drafts.push({ id: v.id, name: v.name, stage: v.stage, createdAt: v.createdAt, updatedAt: v.updatedAt, finalized: v.finalized, operation: v.operation, lastOperation: v.lastOperation, revision: v.revision, siteId: typeof v.site.id === 'string' ? v.site.id : null });
    }
    drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { drafts };
  }

  async create(body: JsonObject): Promise<DraftView> {
    if ((await this.#ids()).length >= MAX_DRAFTS) throw new ApiError(409, 'DRAFT_LIMIT', `There are already ${MAX_DRAFTS} setup drafts; finish or discard some first.`);
    const now = new Date().toISOString();
    const record: DraftRecord = {
      schema: DRAFT_SCHEMA,
      id: `dr_${randomBytes(16).toString('hex')}`,
      createdAt: now,
      updatedAt: now,
      name: cleanName(body.name, ''),
      stage: cleanStage(body.stage, 'website'),
      site: sanitizeDraftSite(body.site),
      checks: {},
      operation: null,
      lastOperation: null,
      finalized: null,
      storage: null,
    };
    await this.#write(record, null);
    return this.view(record);
  }

  async update(id: string, body: JsonObject): Promise<DraftView> {
    if (body.revision === undefined) throw new ApiError(400, 'BAD_REQUEST', 'The request needs "revision": the draft revision this page loaded.');
    const site = body.site === undefined ? undefined : sanitizeDraftSite(body.site);
    return this.#locked(id, async () => {
      const record = await this.#read(id);
      const current = draftRevision(record);
      if (body.revision !== current) throw conflict(current);
      if (record.finalized && site !== undefined && !isDeepStrictEqual(site, record.site)) {
        throw new ApiError(409, 'DRAFT_FINALIZED', `This setup already created site "${record.finalized.siteId}". Change its settings on the site's own screens.`);
      }
      record.name = cleanName(body.name, record.name);
      record.stage = cleanStage(body.stage, record.stage);
      if (site !== undefined) {
        record.site = site;
        // Connection edits invalidate the matching check results.
        for (const [key, check] of Object.entries(record.checks)) if (connectionDigest(site, key) !== check.settingsDigest) delete record.checks[key];
      }
      this.#settle(record);
      record.updatedAt = new Date().toISOString();
      await this.#write(record, current);
      return this.view(record);
    });
  }

  async #moveAside(id: string, where: 'discarded' | 'completed', body: JsonObject): Promise<{ id: string; state: 'discarded' | 'completed'; siteId: string | null }> {
    return this.#locked(id, async () => {
      const record = await this.#read(id);
      const current = draftRevision(record);
      if (body.revision !== undefined && body.revision !== current) throw conflict(current);
      if (where === 'completed' && !record.finalized) throw new ApiError(409, 'DRAFT_NOT_FINALIZED', 'Only a setup that created its site can be completed; discard it instead.');
      if (this.view(record).operation) throw new ApiError(409, 'DRAFT_BUSY', 'An operation of this setup is still running; wait for it to finish.');
      const target = await this.#ensureDir(where);
      await rename(this.#file(id), path.join(target, `${id}.${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
      await syncDirectory(this.dir);
      return { id, state: where, siteId: record.finalized?.siteId ?? null };
    });
  }

  // ------------------------------------------------------------ candidate (validation and checks)

  #checkFacts(): DraftCheckFacts {
    return { o: this.#o, dir: this.dir, sourceChecks: this.#sourceChecks };
  }

  #validateStages(record: DraftRecord, stages: readonly string[]): ReturnType<typeof validateDraftStages> {
    return validateDraftStages(this.#checkFacts(), record, stages);
  }

  /** `POST /api/drafts/:id/validate {stage?}`: the server's rules for one stage (or every stage); writes nothing. */
  async validate(id: string, body: JsonObject): Promise<{ valid: boolean; fields: Record<string, string>; problems: string[] }> {
    const record = await this.#read(id);
    const stage = body.stage === undefined || body.stage === 'all' ? 'all' : cleanStage(body.stage, 'website');
    const stages = stage === 'all' || stage === 'preview' ? Object.keys(STAGE_FIELDS) : [stage];
    const { valid, fields, problems } = await this.#validateStages(record, stages);
    return { valid, fields, problems };
  }

  // ------------------------------------------------------------ checks (B2)

  async check(id: string, key: CheckKey): Promise<{ check: StoredCheck & { stale: boolean; revision?: string | null }; draft: DraftView }> {
    return checkDraft(this.#steps(), this.#checkFacts(), id, key);
  }

  // ------------------------------------------------------------ finalize

  /**
   * `POST /api/drafts/:id/finalize {revision, configRevision}`: the complete
   * draft becomes a site through createSite (validation, uniqueness,
   * WriteLock, configuration revision). Idempotent: a finalized draft returns
   * its earlier result; a configuration that already holds exactly this entry
   * (a finalize that stopped before recording it) is recorded, not duplicated.
   * A refused finalize leaves the draft unchanged and resumable.
   */
  async finalize(id: string, body: JsonObject): Promise<{ draft: DraftView; result: NonNullable<DraftRecord['finalized']> & { restart?: SaveResponse['restart'] }; repeated: boolean }> {
    return this.#locked(id, async () => {
      const record = await this.#read(id);
      const before = draftRevision(record);
      if (record.finalized) return { draft: this.view(record), result: record.finalized, repeated: true };
      if (this.view(record).operation) throw new ApiError(409, 'DRAFT_BUSY', 'An operation of this setup is still running; wait for it to finish.');
      const snapshot = await readProjectSnapshot(this.#o.ctx.file);
      const existing = snapshot.exists && isObject(snapshot.raw) && Array.isArray(snapshot.raw.sites) ? snapshot.raw.sites.find((s) => isObject(s) && s.id === record.site.id) : undefined;
      if (existing !== undefined && isDeepStrictEqual(existing, record.site) && snapshot.revision) {
        record.finalized = { siteId: String(record.site.id), configRevision: snapshot.revision, at: new Date().toISOString(), nextSteps: [], recovered: true };
        record.stage = 'preview';
        this.#settle(record);
        record.updatedAt = record.finalized.at;
        await this.#write(record, before);
        return { draft: this.view(record), result: record.finalized, repeated: true };
      }
      if (body.revision === undefined) throw new ApiError(400, 'BAD_REQUEST', 'The request needs "revision": the draft revision this page loaded.');
      if (body.revision !== before) throw conflict(before);
      if (body.configRevision === undefined) throw new ApiError(400, 'BAD_REQUEST', 'The request needs "configRevision" (null when the configuration file does not exist yet).');
      const startedAt = new Date().toISOString();
      const request = { revision: body.configRevision, site: record.site };
      const response = await this.#o.configLock.run(() => createNewSite(this.#o.ctx, request));
      const at = new Date().toISOString();
      record.finalized = { siteId: String(record.site.id), configRevision: response.revision, at, nextSteps: response.nextSteps };
      record.stage = 'preview';
      this.#settle(record);
      record.lastOperation = { kind: 'finalize', startedAt, finishedAt: at, outcome: 'succeeded', code: null, message: `Site "${String(record.site.id)}" was added to the configuration. Nothing was initialized or published.` };
      record.updatedAt = at;
      await this.#write(record, before);
      return { draft: this.view(record), result: { ...record.finalized, restart: response.restart }, repeated: false };
    });
  }

  // ------------------------------------------------------------ preview and storage preparation of the created site

  /**
   * `POST /api/drafts/:id/preview`: starts the site's NORMAL preview operation
   * (Operations.startPreview, the job `POST /api/sites/:id/preview` starts;
   * progress by polling `GET /api/sites/:id/operations`) and records its job
   * in the draft. Snapshot sources are synced first unless `syncFirst` is given.
   */
  async preview(id: string, body: JsonObject): Promise<{ job: Job; draft: DraftView }> {
    return this.#locked(id, async () => {
      const record = await this.#read(id);
      const before = draftRevision(record);
      this.#settle(record);
      if (!record.finalized) throw new ApiError(409, 'DRAFT_NOT_FINALIZED', 'Create the site first (finalize the setup), then prepare its preview.');
      if (record.operation) throw new ApiError(409, 'DRAFT_BUSY', `Another operation of this setup is running (${record.operation.kind}).`);
      const site = await this.#o.resolvedSite(record.finalized.siteId);
      const request = previewRequest({ ...body, ...(body.syncFirst === undefined ? { syncFirst: site.sources.filter((s) => s.enabled !== false && s.plugin !== 'local-markdown').map((s) => s.id) } : {}) });
      const job = this.#o.operations.startPreview(site, { ...request, registry: await registryOf(this.#o.env) });
      record.operation = { kind: 'preview', startedAt: job.startedAt, instance: this.instance, pid: process.pid, siteId: site.id, jobId: job.id };
      record.updatedAt = new Date().toISOString();
      await this.#write(record, before);
      return { job, draft: this.view(record) };
    });
  }

  #steps(): DraftSteps {
    return { files: this.#files, instance: this.instance, settle: (record) => this.#settle(record), view: (record) => this.view(record) };
  }

  /**
   * Runs `POST /api/sites/:id/initialize` and records it in the site's
   * finalized setup draft (if there is one): operation while it runs, then
   * its outcome. Without a draft it just runs.
   */
  async trackInitialize(site: Site): Promise<InitializeResult> {
    return trackDraftInitialize(this.#steps(), this.#o.initializations, site);
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ApiError(400, 'BAD_REQUEST', 'Malformed ID.');
  }
}
