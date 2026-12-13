// Code capture (with repository provenance), moved from index.ts:
// pinning and validating a code release, its create-only uploads and provenance, and the two operations
// that capture one (init, prepareCode).
import path from 'node:path';

import { QUERY_FILE, parseQueryConfig } from '@foliwake/release-formats/query';
import {
  putCodeRelease,
  putContentRelease,
  putRecordAt,
  putSiteRelease,
} from '@foliwake/versioned-repository/foliwake-records';

import {
  type CodeArtifact,
  type CodeReleaseBuild,
  CODE_CONTENT_TYPES,
  buildCodeRelease,
  rememberStoredArtifact,
  storeIntegrityGeneration,
} from './code.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { messageOf } from './facts.js';
import { type GitRevision, captureRevision } from './git.js';
import { indexFields, indexScope } from './index-steps.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import type { CaptureRequest } from './publisher-requests.js';
import type { PublishResult, PublisherOptions } from './publisher-types.js';
import {
  type CodeReleaseId,
  type CodeReleaseRecord,
  type SiteReleaseRecord,
  type SourceRepository,
  HTML_CONTRACT,
  codeFileKey,
  codeProvenanceKey,
  codeProvenanceRecord,
  codeReleaseId,
  contentReleaseId,
  contentReleaseRecord,
  newSiteReleaseId,
  normalizeSourceRepository,
  optionalPropertyOf,
  propertyOf,
} from './records.js';
import type { PublisherSteps } from './step-types.js';
import { knownCodeFileKeys } from './upload-session.js';
import { sectionsSourceProblem } from '../content/site-code.js';
import * as timings from '../observability/timings.js';
import { StoreError } from '../store/errors.js';

// A repository-binding error code passed through as a PublishError code.
const isCodeErrorCode = (value: unknown): value is `CODE_${string}` =>
  typeof value === 'string' && value.startsWith('CODE_');

// A built code release that passed validation, with the revision it came from.
type CapturedCode = {
  cdId: CodeReleaseId;
  code: Extract<CodeReleaseBuild, { record: CodeReleaseRecord }>;
  sha: string;
  sourceRevision: GitRevision;
};

type CodeRules = ReturnType<typeof codeRules>;
type Capture = ReturnType<typeof codeCapture>;

export interface CodeRuleSteps {
  sourcePlugins: readonly string[];
  authoringOf: PublisherSteps['authoringOf'];
}

/** The default dialect a code release sets, checked against the sources and against live pages. */
export function codeRules({ sourcePlugins, authoringOf }: CodeRuleSteps) {
  function refuseDefaultForSources(authoring: string | null): void {
    const problem = sectionsSourceProblem(authoring, sourcePlugins);
    if (problem !== null) throw new PublishError('CODE_RELEASE_INVALID', problem);
  }

  // Changing the default on a site with live pages is a whole-site rebuild: entries compiled under
  // the old default would otherwise stay live next to pages compiled under the new one.
  async function refuseDefaultChange(live: LiveState, artifact: CodeArtifact): Promise<void> {
    const hasLivePages = Object.keys(live.cr.entries).length > 0;
    if (!hasLivePages) return;
    const liveDefault = await authoringOf(live.sr.code_release);
    if (liveDefault === artifact.authoring) return;
    throw new PublishError(
      'AUTHORING_DEFAULT_CHANGED',
      `Code release ${artifact.id} sets the default dialect to ${artifact.authoring ?? 'none'}, but live code has ${liveDefault ?? 'none'}. On a site with live pages that needs a whole-site rebuild (\`migration prepare\`, \`migration commit\`); live is unchanged.`,
    );
  }

  return { refuseDefaultForSources, refuseDefaultChange };
}

export type CaptureSteps = Pick<PublisherSteps, 'progress' | 'hook'> &
  Pick<CodeRules, 'refuseDefaultForSources'> & { cwd: string; repository: PublisherOptions['repository'] | null };

/** A code release captured from a pinned clean revision, with the repository binding it records. */
export function codeCapture({ db, ts }: PublisherCore, steps: CaptureSteps) {
  const { cwd, repository, progress, hook, refuseDefaultForSources } = steps;

  // Pins `rev`, refuses dirty inputs, reads the inputs from that commit and
  // validates the release (contract §3.2 + shared descriptor rules). Nothing
  // is uploaded here. Records the pinned revision and code ID on the intent.
  async function captureCode(intent: PublishIntent, rev: string): Promise<CapturedCode> {
    progress(intent, 'capturing');
    const captured = await captureRevision({ cwd, rev, afterPin: () => hook('afterCodePin', intent) });
    intent.source_revision = captured.sourceRevision;
    db.saveIntent(intent, ts());
    const code = await buildCodeRelease({ inputs: captured.files, htmlContract: HTML_CONTRACT });
    if (code.problems) {
      throw new PublishError(
        'CODE_RELEASE_INVALID',
        `Code release from ${captured.sourceRevision} is invalid: ${code.problems.join('; ')}`,
        {
          diagnostics: code.diagnostics.length ? code.diagnostics : undefined,
        },
      );
    }
    refuseDefaultForSources(code.authoring);
    const cdId = codeReleaseId(code.record);
    intent.code_release = cdId;
    db.saveIntent(intent, ts());
    return { cdId, code, sha: captured.sha, sourceRevision: captured.sourceRevision };
  }

  // The repository binding for a capture. `requested` (per call)
  // wins; otherwise the publisher's `repository` option (object or async
  // function, e.g. the site context's verifyRepository). Resolved before any
  // capture or upload, so a mismatch writes nothing. null = not recorded.
  async function resolveRepository(intent: PublishIntent, requested: unknown): Promise<SourceRepository | null> {
    let value = requested;
    if (value === undefined) {
      try {
        value = typeof repository === 'function' ? await repository() : repository;
      } catch (error) {
        const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
        if (isCodeErrorCode(code)) throw new PublishError(code, messageOf(error), { cause: error });
        throw error;
      }
    }
    const normalized = normalizeSourceRepository(value);
    if (normalized === undefined) {
      throw new PublishError(
        'PUBLISH_BAD_REQUEST',
        '`repository` must be { mode: "remote" | "local", identity } from the verified repository binding.',
      );
    }
    if (normalized) {
      intent.source_repository = normalized;
      db.saveIntent(intent, ts());
    }
    return normalized;
  }

  return { captureCode, resolveRepository };
}

/** Provenance records of (code ID, SHA): written create-only, and read back for promotions. */
export function codeProvenance({ store, db }: PublisherCore, { upload }: Pick<PublisherSteps, 'upload'>) {
  // Create-only provenance record. The key is (code ID, SHA); a record for
  // the same pair written before repository binding (or under another
  // identity) is kept as it is: immutable records are never rewritten.
  async function uploadProvenance(
    cdId: CodeReleaseId,
    sha: string,
    sourceRevision: string,
    sourceRepository: SourceRepository | null,
  ): Promise<void> {
    const key = codeProvenanceKey(cdId, sha);
    try {
      await upload(putRecordAt(store, key, codeProvenanceRecord(cdId, sourceRevision, sourceRepository)));
    } catch (error) {
      if (!(error instanceof StoreError) || error.kind !== 'integrity') throw error;
      const existing = await store.get(key);
      let record: unknown = null;
      try {
        record = existing.status === 'ok' ? JSON.parse(existing.body.toString('utf8')) : null;
      } catch {
        record = null;
      }
      if (
        optionalPropertyOf(record, 'schema') !== 'code-provenance/1' ||
        propertyOf(record, 'code_release') !== cdId ||
        propertyOf(record, 'source_revision') !== sourceRevision
      ) {
        throw error;
      }
    }
  }

  // Recorded repository identity of (code ID, revision): SQLite first, then
  // the store's provenance record. null when it was never recorded.
  async function provenanceRepository(cdId: CodeReleaseId, revision: string): Promise<SourceRepository | null> {
    const known = db.provenanceRepository(cdId, revision);
    if (known) return known;
    const object = await store.get(codeProvenanceKey(cdId, revision.replace(/^git:/, '')));
    if (object.status !== 'ok') return null;
    try {
      return (
        normalizeSourceRepository(propertyOf(JSON.parse(object.body.toString('utf8')), 'source_repository')) ?? null
      );
    } catch {
      return null;
    }
  }

  return { uploadProvenance, provenanceRepository };
}

export type CodeUploadSteps = Pick<PublisherSteps, 'progress' | 'uploadSession' | 'forEachBounded'> &
  Pick<ReturnType<typeof codeProvenance>, 'uploadProvenance'>;

/** The create-only uploads of a captured code release. */
export function codeUpload({ store, db, ts }: PublisherCore, steps: CodeUploadSteps) {
  const { progress, uploadSession, forEachBounded, uploadProvenance } = steps;

  // Create-only uploads: every file, then the record (its presence implies the
  // files), then the provenance record; then SQLite provenance.
  async function uploadCode(
    intent: PublishIntent,
    { cdId, code, sha, sourceRevision }: CapturedCode,
  ): Promise<boolean> {
    progress(intent, 'uploading');
    // a failure from here on: the release is not remembered as verified
    const integrity = storeIntegrityGeneration(store);
    // Every file, OBJECT_CONCURRENCY at a time, before the record that lists them; a release prepared before is
    // checked, not sent again.
    const session = uploadSession(knownCodeFileKeys(db.provenanceOf(cdId).length > 0, cdId, code.files.keys()));
    await forEachBounded([...code.files], async ([file, bytes]) => {
      await session.put(
        codeFileKey(cdId, file),
        bytes,
        CODE_CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
      );
    });
    const { created, bytes: recordBytes } = await putCodeRelease(store, cdId, code.record);
    // the rebuild and review reuse it; a release checks the store
    await rememberStoredArtifact(store, cdId, code.files, recordBytes, integrity);
    const sourceRepository = intent.source_repository ?? null;
    await uploadProvenance(cdId, sha, sourceRevision, sourceRepository);
    db.recordProvenance({
      codeRelease: cdId,
      sourceRevision,
      operationId: intent.operation_id,
      at: ts(),
      sourceRepository,
    });
    return created;
  }

  return { uploadCode };
}

export type InitSteps = Pick<PublisherSteps, 'newIntent' | 'guarded' | 'terminal' | 'readLiveRef' | 'upload'> &
  Pick<PublisherSteps, 'prepareIndexes' | 'uploadIndexes' | 'commitLoop' | 'attachEligibility'> &
  Pick<Capture, 'resolveRepository' | 'captureCode'> &
  Pick<ReturnType<typeof codeUpload>, 'uploadCode'>;

// The first live release of a site: its first code release, captured like prepareCode, and no pages.
//
// init captures the pinned clean revision `rev` (default HEAD) exactly like
// prepareCode, so the workspace must be a Git repository with those inputs
// committed and clean.
export function initOp({ store, db, site, ts }: PublisherCore, steps: InitSteps) {
  const { newIntent, guarded, terminal, readLiveRef, resolveRepository, captureCode, uploadCode } = steps;
  const { upload, prepareIndexes, uploadIndexes, commitLoop, attachEligibility } = steps;

  async function init({
    rev = 'HEAD',
    requestedBy,
    repository: requestedRepository,
  }: CaptureRequest = {}): Promise<PublishResult> {
    const intent = newIntent('code_release', { requestedBy, init: true });
    return guarded(intent, async () => {
      if (await readLiveRef()) {
        return terminal(
          intent,
          'failed',
          'PUBLISH_ALREADY_INITIALIZED',
          'refs/live.json already exists; init runs only once per site.',
        );
      }
      intent.base = { generation: 0, site_release: null, ref_token: null, code_release: null };
      await resolveRepository(intent, requestedRepository);
      const captured = await captureCode(intent, rev);
      const { cdId } = captured;
      const htmlContract = captured.code.record.html_contract;
      const crRecord = contentReleaseRecord({}, htmlContract);
      const crId = contentReleaseId(crRecord);
      const srId = newSiteReleaseId();
      intent.target = { generation: 1, content_release: crId, code_release: cdId, site_release: srId };
      intent.invalidation = { urls: [], all_html: true, state: 'not_started', attempts: 0 };
      db.saveIntent(intent, ts());

      await uploadCode(intent, captured);
      await upload(putContentRelease(store, 'live', crId, crRecord), intent);
      // the first release: indexes may be empty
      const builtIndexes = await prepareIndexes(crRecord.entries, cdId, intent, captured.code.record);
      await uploadIndexes(builtIndexes, '');
      intent.invalidation = { ...intent.invalidation, urls: indexScope({}, indexFields(builtIndexes)) };
      db.saveIntentBody(intent); // before `prepared` (no transition)
      const srRecord: SiteReleaseRecord = {
        schema: 'site-release/1',
        site,
        content_release: crId,
        code_release: cdId,
        html_contract: htmlContract,
        parent: null,
        operation: { id: intent.operation_id, kind: 'code_release', pages: [] },
        source_revision: captured.sourceRevision,
        created_at: ts(),
      };
      if (intent.source_repository) srRecord.source_repository = intent.source_repository;
      Object.assign(srRecord, indexFields(builtIndexes));
      // The first release: no media, and its code release.
      await attachEligibility(intent, srRecord, { channel: 'live', parent: null, entries: crRecord.entries });
      await upload(putSiteRelease(store, 'live', srId, srRecord), intent);
      db.saveIntent(intent, ts(), 'prepared');
      return commitLoop(intent);
    });
  }

  return { init };
}

export type PrepareCodeSteps = Pick<PublisherSteps, 'newIntent' | 'guarded' | 'progress'> &
  Pick<Capture, 'resolveRepository' | 'captureCode'> &
  Pick<ReturnType<typeof codeUpload>, 'uploadCode'> & { sitemapOrigin: string | null };

/** `code prepare`: the immutable artifact only. */
export function prepareCodeOp({ db, ts }: PublisherCore, steps: PrepareCodeSteps) {
  const { newIntent, guarded, progress, resolveRepository, captureCode, uploadCode, sitemapOrigin } = steps;

  // Prepare: immutable artifact only. No live/preview/branch reads or writes.
  async function prepareCode({
    rev = 'HEAD',
    requestedBy,
    repository: requestedRepository,
  }: CaptureRequest = {}): Promise<PublishResult> {
    const intent = newIntent('code_prepare', { requestedBy, channel: null });
    return guarded(intent, async () => {
      await timings.phase('code.repository', () => resolveRepository(intent, requestedRepository));
      const captured = await timings.phase('code.capture', () => captureCode(intent, rev));
      const created = await timings.phase('code.upload', () => uploadCode(intent, captured));
      intent.created = created;
      db.saveIntent(
        intent,
        ts(),
        'done',
        created ? 'code release prepared' : 'code release already prepared (identical artifact)',
      );
      progress(intent, 'done');
      const out: PublishResult = {
        operationId: intent.operation_id,
        kind: 'code_prepare',
        state: 'done',
        codeRelease: captured.cdId,
        sourceRevision: captured.sourceRevision,
        created,
      };
      if (intent.source_repository) out.sourceRepository = intent.source_repository;
      const warnings = [...(captured.code.warnings ?? [])];
      // query-index.md §3: a declared sitemap is built only with the site's canonical origin.
      const query = captured.code.files.get(QUERY_FILE);
      if (query !== undefined && sitemapOrigin === null && parseQueryConfig(query).config?.sitemap) {
        warnings.push({
          code: 'SITEMAP_ORIGIN_MISSING',
          severity: 'warning',
          file: QUERY_FILE,
          line: 1,
          column: 1,
          component: null,
          field: 'sitemap',
          message: `${QUERY_FILE} declares a sitemap, but this site has no canonical origin (sites[].sitemap.origin); no sitemap is built.`,
          fix: 'Add "sitemap": { "origin": "https://…" } to the site in the project configuration.',
        });
      }
      if (warnings.length) out.warnings = warnings;
      return out;
    });
  }

  return { prepareCode };
}
