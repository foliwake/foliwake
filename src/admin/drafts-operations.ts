// The long-running operations of a setup draft (drafts.ts): a check (B2) and the storage preparation
// of its created site, each recorded in the draft while it runs and settled when it ends.

import type { Site } from '../sites/config.js';
import type { CheckResult } from './checks.js';
import { ApiError } from './errors.js';
import type { Initializations, InitializeResult } from './initialize.js';
import { type DraftCheckFacts, runDraftCheck, validateDraftStages } from './drafts-checks.js';
import type { DraftFiles } from './drafts-files.js';
import {
  type CheckKey,
  type DraftRecord,
  type DraftView,
  type StoredCheck,
  connectionDigest,
  connectionOf,
  draftRevision,
} from './drafts-record.js';

/** What the operations use of SetupDrafts: its draft files, its instance and how it settles and shows a record. */
export interface DraftSteps {
  files: DraftFiles;
  instance: string;
  settle: (record: DraftRecord) => void;
  view: (record: DraftRecord) => DraftView;
}

export async function checkDraft(
  steps: DraftSteps,
  facts: DraftCheckFacts,
  id: string,
  key: CheckKey,
): Promise<{ check: StoredCheck & { stale: boolean; revision?: string | null }; draft: DraftView }> {
  const stage = key === 'repository' ? 'frontend' : key === 'storage-access' ? 'hosting' : 'content';
  const sourceId = key.startsWith('source:') ? key.slice('source:'.length) : null;
  const startedAt = new Date().toISOString();
  // 1. Validate the stage, then record the operation.
  const { site, settingsDigest } = await startCheck(steps, facts, { id, key, stage, sourceId, startedAt });
  // 2. Run the existing check (read-only; bounded).
  let result: CheckResult | (CheckResult & { code: string | null }) | null = null;
  let failure: unknown = null;
  try {
    result = await runDraftCheck(facts, site, key, sourceId);
  } catch (error) {
    failure = error;
  }
  // 3. Store the result if the tested fields are unchanged; clear the operation.
  return finishCheck(steps, { id, key, startedAt, settingsDigest, result, failure });
}

/** One check of a draft: the draft, the check and when it started. */
type CheckRun = { id: string; key: CheckKey; startedAt: string };

async function startCheck(
  steps: DraftSteps,
  facts: DraftCheckFacts,
  run: CheckRun & { stage: string; sourceId: string | null },
): Promise<{ site: Site; settingsDigest: string }> {
  const { files, instance, settle } = steps;
  const { id, key, stage, sourceId, startedAt } = run;
  return files.locked(id, async () => {
    const record = await files.read(id);
    const before = draftRevision(record);
    settle(record);
    if (record.finalized)
      throw new ApiError(
        409,
        'DRAFT_FINALIZED',
        `This setup already created site "${record.finalized.siteId}"; run checks on the site's own screens.`,
      );
    if (record.operation)
      throw new ApiError(
        409,
        'DRAFT_BUSY',
        `Another operation of this setup is running (${record.operation.kind}); wait for it to finish.`,
      );
    if (sourceId !== null && connectionOf(record.site, key) === undefined)
      throw new ApiError(404, 'SOURCE_UNKNOWN', `This setup has no content source "${sourceId}".`);
    const v = await validateDraftStages(facts, record, [stage]);
    if (!v.valid || !v.site) {
      const fields = v.valid ? v.otherFields : v.fields;
      const first = Object.values(fields)[0] ?? v.problems[0];
      throw new ApiError(
        422,
        'DRAFT_INCOMPLETE',
        first ? (v.valid ? `Another step has a problem: ${first}` : first) : 'Fill in this step before checking it.',
        { fields, problems: v.problems },
      );
    }
    record.operation = { kind: `check:${key}`, startedAt, instance: instance, pid: process.pid };
    record.updatedAt = startedAt;
    await files.write(record, before);
    return { site: v.site, settingsDigest: connectionDigest(record.site, key) as string };
  });
}

async function finishCheck(
  steps: DraftSteps,
  run: CheckRun & {
    settingsDigest: string;
    result: CheckResult | (CheckResult & { code: string | null }) | null;
    failure: unknown;
  },
): Promise<{ check: StoredCheck & { stale: boolean; revision?: string | null }; draft: DraftView }> {
  const { files, instance, settle, view } = steps;
  const { id, key, startedAt, settingsDigest, result, failure } = run;
  return files.locked(id, async () => {
    const record = await files.read(id);
    const before = draftRevision(record);
    const finishedAt = new Date().toISOString();
    if (record.operation?.instance === instance && record.operation.kind === `check:${key}`) record.operation = null;
    settle(record);
    const stale = connectionDigest(record.site, key) !== settingsDigest;
    let stored: StoredCheck | null = null;
    if (result) {
      stored = {
        ok: result.ok,
        checkedAt: result.checkedAt,
        settingsDigest,
        message: result.message,
        ...(result.target !== undefined ? { target: result.target } : {}),
        ...('code' in result ? { code: result.code ?? null } : {}),
        ...(result.items ? { items: result.items } : {}),
      };
      if (!stale) record.checks[key] = stored;
      record.lastOperation = {
        kind: `check:${key}`,
        startedAt,
        finishedAt,
        outcome: result.ok ? 'succeeded' : 'failed',
        code: 'code' in result ? (result.code ?? null) : null,
        message: result.message,
      };
    } else {
      const code = failure instanceof ApiError ? failure.code : 'CHECK_FAILED';
      record.lastOperation = {
        kind: `check:${key}`,
        startedAt,
        finishedAt,
        outcome: 'failed',
        code,
        message:
          failure instanceof ApiError
            ? failure.message
            : 'The check failed unexpectedly; details are in the admin process output.',
      };
    }
    record.updatedAt = finishedAt;
    await files.write(record, before);
    if (!stored) {
      if (failure instanceof ApiError) throw failure;
      console.error(
        `foliwake admin: draft check ${key} failed: ${failure instanceof Error ? failure.message : String(failure)}`,
      );
      throw new ApiError(
        500,
        'CHECK_FAILED',
        'The check failed unexpectedly; details are in the admin process output.',
      );
    }
    return { check: { ...stored, stale }, draft: view(record) };
  });
}

/** The finalized draft of a site, if any (setup in progress for it). */
export async function draftOfSite(files: DraftFiles, siteId: string): Promise<string | null> {
  for (const id of await files.ids()) {
    const record = await files.read(id).catch(() => null);
    if (record?.finalized?.siteId === siteId) return id;
  }
  return null;
}

export async function trackDraftInitialize(
  steps: DraftSteps,
  initializations: Initializations,
  site: Site,
): Promise<InitializeResult> {
  const { files, instance, settle } = steps;
  const id = await draftOfSite(files, site.id);
  if (!id) return initializations.run(site);
  const startedAt = new Date().toISOString();
  await files.locked(id, async () => {
    const record = await files.read(id);
    const before = draftRevision(record);
    settle(record);
    if (record.operation && record.operation.kind !== 'initialize')
      throw new ApiError(409, 'DRAFT_BUSY', `Another operation of this setup is running (${record.operation.kind}).`);
    record.operation = { kind: 'initialize', startedAt, instance: instance, pid: process.pid, siteId: site.id };
    record.updatedAt = startedAt;
    await files.write(record, before);
  });
  let result: InitializeResult | null = null;
  let failure: unknown = null;
  try {
    result = await initializations.run(site);
  } catch (error) {
    failure = error;
  }
  await files
    .locked(id, async () => {
      const record = await files.read(id);
      const before = draftRevision(record);
      const finishedAt = new Date().toISOString();
      if (record.operation?.kind === 'initialize' && record.operation.instance === instance) record.operation = null;
      settle(record);
      if (result) record.storage = { state: result.state, at: finishedAt, siteRelease: result.siteRelease };
      record.lastOperation = result
        ? { kind: 'initialize', startedAt, finishedAt, outcome: 'succeeded', code: null, message: result.message }
        : {
            kind: 'initialize',
            startedAt,
            finishedAt,
            outcome: 'failed',
            code: failure instanceof ApiError ? failure.code : 'INITIALIZE_FAILED',
            message: failure instanceof ApiError ? failure.message : 'Preparing storage failed.',
          };
      record.updatedAt = finishedAt;
      await files.write(record, before);
    })
    .catch((error: unknown) =>
      console.error(
        `foliwake admin: could not record storage preparation in draft ${id}: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  if (failure) throw failure;
  return result as InitializeResult;
}
