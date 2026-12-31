// The work of `sites.status`: the publisher's status, with what the fields hold
// made safe. Which keys leave is decided by the output schema (status-schema.ts).
import { isValidId } from '../../content/paths.js';
import { isCodeReleaseId } from '../../publish/code.js';
import { type PreviewVersion, type PublisherStatus, isSiteReleaseId } from '../../publish/index.js';
import { organizationOf } from '../grants.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { type Scrub, scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { readDeployRecord } from '../code/deploy-record.js';
import { codeRolloutOf } from './code-rollout.js';
import { fileLimitsStatus } from './file-status.js';

const INVALID = '<invalid>';

type Operation = PublisherStatus['operations'][number];
type SourceRepository = NonNullable<Operation['source_repository']>;

function pageIds(pages: string[]): string[] {
  return pages.map((page) => (isValidId(page) ? page : INVALID));
}

function rollbackTarget(target: string | null): string | null {
  if (target == null) return null;
  return isSiteReleaseId(target) || isCodeReleaseId(target) ? target : INVALID;
}

function operationCode(code: string | null): string | null {
  if (code == null) return null;
  return isCodeReleaseId(code) ? code : INVALID;
}

function scrubOptional(text: string | null | undefined, scrub: Scrub): string | null {
  return text == null ? null : scrub(text);
}

// A local checkout's identity is its path, also an old one the site's settings no longer know.
function safeRepository(repository: SourceRepository | null, scrub: Scrub): SourceRepository | null {
  if (repository == null) return null;
  return { mode: repository.mode, identity: repository.mode === 'local' ? 'local' : scrub(repository.identity) };
}

function safeOperation(operation: Operation, scrub: Scrub) {
  return {
    ...operation,
    pages: pageIds(operation.pages),
    message: scrubOptional(operation.message, messageScrub(scrub)),
    rollback_to: rollbackTarget(operation.rollback_to),
    code_release: operationCode(operation.code_release),
    source_revision: scrubOptional(operation.source_revision, scrub),
    source_repository: safeRepository(operation.source_repository, scrub),
    block_warnings: operation.block_warnings.map((warning) => ({
      ...warning,
      block: scrub(warning.block),
      pages: pageIds(warning.pages),
      message: messageScrub(scrub)(warning.message),
    })),
  };
}

// A source's revision is whatever its plugin reports.
function safePreviewVersion(version: PreviewVersion, scrub: Scrub) {
  const inputs = version.inputs && Object.entries(version.inputs).map(([source, input]) => [source, { ...input, revision: scrubOptional(input.revision, scrub) }]);
  return {
    ...version,
    pages: version.pages && pageIds(version.pages),
    inputs: inputs && Object.fromEntries(inputs),
    ...(version.source_revision ? { source_revision: scrub(version.source_revision) } : {}),
  };
}

// The site's code release mode and last deploy; a runtime without settings (or unreadable ones) has none.
async function deploySettings(runtime: CoreRuntime, siteId: string) {
  try {
    const settings = await runtime.siteSettings(siteId);
    return { mode: settings.codeRelease ?? 'auto', lastDeploy: await readDeployRecord(settings.stateDir) };
  } catch {
    return { mode: 'auto' as const, lastDeploy: null };
  }
}

const RETIRED_SITEMAP =
  'The setting "sitemap" of this site is not used any more. Remove it, set "liveUrl", and write `sitemap: true` in ' +
  'site.yaml of the site code.';

async function retiredSettings(runtime: CoreRuntime, id: string): Promise<string[]> {
  try {
    return (await runtime.siteSettings(id)).hasRetiredSitemap ? [RETIRED_SITEMAP] : [];
  } catch {
    return []; // the status says elsewhere what cannot be read
  }
}

/** `none`: the answer lists no operation; the reader is asked only for the one `codeRollout` reads. */
export interface SiteStatusOptions {
  operations: 'all' | 'none';
}

const ALL_OPERATIONS: SiteStatusOptions = { operations: 'all' };

export async function readSiteStatus(runtime: CoreRuntime, site: CoreSite, options = ALL_OPERATIONS) {
  const deploy = await deploySettings(runtime, site.id);
  const files = await fileLimitsStatus(runtime, site.id);
  const reader = await runtime.openStatusReader(site.id);
  const listed = options.operations === 'all';
  try {
    const status = await reader.status({ operations: listed ? 'all' : 'last-migration' });
    const previewVersion = await reader.previewVersion();
    const scrub = scrubberFor(site.privateValues);
    return {
      ...status,
      site: site.id,
      org: organizationOf(site),
      live: status.live && { ...status.live, source_revision: scrubOptional(status.live.source_revision, scrub), source_repository: safeRepository(status.live.source_repository, scrub) },
      previewVersion: previewVersion && safePreviewVersion(previewVersion, scrub),
      operations: listed ? status.operations.map((operation) => safeOperation(operation, scrub)) : [],
      pendingByCache: status.pendingByCache.map((owed) => ({
        ...owed,
        target: scrubOptional(owed.target, scrub),
        lastError: scrubOptional(owed.lastError, messageScrub(scrub)),
      })),
      cache: { configured: status.cache.configured, target: scrubOptional(status.cache.target, scrub) },
      codeRollout: codeRolloutOf(status, previewVersion, scrub, operationCode, deploy),
      files,
      notes: await retiredSettings(runtime, site.id),
    };
  } finally {
    reader.close();
  }
}
