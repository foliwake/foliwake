// Validation and checks of a setup draft (drafts.ts, B2): the draft as a candidate site with
// neutral placeholders for the stages not under test, then the existing read-only checks.

import path from 'node:path';

import type { Site } from '../sites/config.js';
import { readSiteBinding, readStateBinding } from '../sites/binding.js';
import { type CheckResult, abortableStore, checkRepository, checkStorageAccess, withTimeout } from './checks.js';
import { type JsonObject, validateCandidate } from './config-file.js';
import type { SetupDraftsOptions } from './drafts.js';
import { fieldInStage } from './drafts-input.js';
import type { CheckKey, DraftRecord } from './drafts-record.js';
import { type SourceChecks, registryOf, validateSiteSources } from './sources.js';
import { currentRaw, readProjectSnapshot } from './writes.js';

/** What the checks of a draft read: the admin options, the drafts directory and the drafts' own SourceChecks. */
export interface DraftCheckFacts {
  o: Pick<SetupDraftsOptions, 'ctx' | 'env' | 'checkTimeoutMs'>;
  dir: string;
  sourceChecks: SourceChecks;
}

/**
 * The configuration with this draft appended as a new site. Stages not in
 * `include` that the draft has not filled get neutral placeholders (never
 * contacted, never created), so one stage can be validated or checked
 * before the later ones are filled in.
 */
export async function draftCandidate(
  facts: DraftCheckFacts,
  record: DraftRecord,
  include: readonly string[],
): Promise<{ raw: JsonObject; siteIndex: number; siteId: string }> {
  const { o, dir } = facts;
  const snapshot = await readProjectSnapshot(o.ctx.file);
  const raw: JsonObject = snapshot.exists ? structuredClone(currentRaw(snapshot)) : { version: 1, sites: [] };
  const sites = raw.sites as unknown[];
  const site = structuredClone(record.site);
  const tag = record.id.slice(3, 15);
  if (typeof site.id !== 'string' || !site.id) site.id = `draft-${tag}`;
  const has = (stage: string) => include.includes(stage);
  // A stage under test keeps exactly what the draft holds; the others are REPLACED by placeholders,
  // so a half-filled later step neither hides this step's problems nor takes part in its check.
  if (!has('frontend')) site.code = { root: '.', repository: null };
  if (!has('content'))
    site.sources = [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '.' } }];
  if (!has('hosting')) {
    site.storage = { endpoint: 'http://127.0.0.1:9', bucket: `draft-check-${tag}` };
    site.stateDir = path.join(dir, 'probe-state', record.id);
    delete site.cache;
  }
  if (!has('website')) {
    for (const key of [
      'liveHosts',
      'liveAliases',
      'previewBaseHost',
      'branchHostDomain',
      'previewUrl',
      'liveUrl',
      'previewTokenEnv',
    ])
      delete site[key];
    if (raw.addresses === undefined) {
      site.liveHosts = [`${site.id}.draft-check.invalid`];
      site.previewBaseHost = `preview.${site.id}.draft-check.invalid`;
    } else site.branchHostDomain = null;
  }
  sites.push(site);
  return { raw, siteIndex: sites.length - 1, siteId: site.id as string };
}

export async function validateDraftStages(
  facts: DraftCheckFacts,
  record: DraftRecord,
  stages: readonly string[],
): Promise<{
  valid: boolean;
  fields: Record<string, string>;
  otherFields: Record<string, string>;
  problems: string[];
  site: Site | null;
}> {
  const { o } = facts;
  const { raw, siteIndex, siteId } = await draftCandidate(facts, record, stages);
  const v = await validateCandidate({ raw, file: o.ctx.file, env: o.env, siteIndex, siteId });
  const fields: Record<string, string> = {};
  const otherFields: Record<string, string> = {};
  for (const [field, message] of Object.entries(v.fields))
    (fieldInStage(field, stages) ? fields : otherFields)[field] = message;
  const problems = v.problems.filter((p) => p.includes(`"${siteId}"`) || p.includes(`(${siteId})`));
  // A problem that names no field and not this site (e.g. the file itself) is shown too.
  if (!v.valid && Object.keys(v.fields).length === 0 && problems.length === 0) problems.push(...v.problems);
  const site = v.project?.sites.get(siteId) ?? null;
  if (site && stages.includes('content')) {
    const sources = await validateSiteSources({
      site,
      afterRaw: (raw.sites as JsonObject[])[siteIndex] as JsonObject,
      beforeRaw: null,
      registry: await registryOf(o.env),
    });
    Object.assign(fields, sources.fields);
    problems.push(...sources.problems);
  }
  // This stage is valid when it has no problem of its own (other stages may still have some).
  return { valid: Object.keys(fields).length === 0 && problems.length === 0, fields, otherFields, problems, site };
}

export async function runDraftCheck(
  facts: DraftCheckFacts,
  site: Site,
  key: CheckKey,
  sourceId: string | null,
): Promise<CheckResult | (CheckResult & { code: string | null })> {
  const { o, sourceChecks } = facts;
  const timeoutMs = o.checkTimeoutMs;
  if (key === 'repository') {
    const signal = AbortSignal.timeout(timeoutMs);
    return withTimeout(checkRepository(site, null, { signal }), timeoutMs + 500, null, site.codeRoot);
  }
  if (key === 'storage-access') {
    // HEAD bucket (never created), credentials present, binding: read-only.
    const signal = AbortSignal.timeout(timeoutMs);
    const result = await withTimeout(
      checkStorageAccess({ file: o.ctx.file }, site, null, { signal }),
      timeoutMs + 500,
      null,
      site.storageTarget,
    );
    return newSiteBinding(facts, site, result);
  }
  const r = await sourceChecks.run(site, sourceId ?? '', { registry: await registryOf(o.env), env: o.env, timeoutMs });
  return {
    ok: r.ok,
    checkedAt: r.checkedAt,
    revision: r.revision,
    target: r.target,
    message: r.message,
    items: r.items,
    code: r.code,
  };
}

/**
 * A site that does not exist yet cannot be bound: for the setup, a reachable
 * bucket with NO Foliwake records (no site.json, no refs/live.json) and a
 * state folder without a binding is the expected starting point ("Prepare
 * storage" binds it). Read from the bucket and the folder, never inferred
 * from a message. Any other binding problem stays a failure.
 */
async function newSiteBinding(facts: DraftCheckFacts, site: Site, result: CheckResult): Promise<CheckResult> {
  const { o } = facts;
  const items = result.items ?? [];
  const binding = items.find((i) => i.name === 'Binding');
  if (
    result.ok ||
    !binding ||
    binding.ok ||
    !items.every((i) => i === binding || i.ok) ||
    site.missingCredentials.length ||
    !site.store
  )
    return result;
  try {
    const signal = AbortSignal.timeout(o.checkTimeoutMs);
    const store = abortableStore(
      { ...site.store, accessKeyId: site.store.accessKeyId ?? '', secretAccessKey: site.store.secretAccessKey ?? '' },
      signal,
    );
    const fresh =
      (await readSiteBinding(store)) === null &&
      (await store.get('refs/live.json')).status === 'missing' &&
      (await readStateBinding(site.stateDir)) === null;
    if (!fresh) return result;
  } catch {
    return result;
  }
  const out: CheckResult = {
    ...result,
    ok: true,
    message:
      'Bucket reachable and holds no Foliwake site yet; “Prepare storage” binds it to this website. Publishing permissions have not been tested. Nothing was written.',
    items: items.map((i) =>
      i === binding
        ? { name: 'Binding', ok: true, message: 'Not bound to any site yet (expected for a new website).' }
        : i,
    ),
  };
  return out;
}
