// The work of `migration.prepare` and `migration.commit`. Both run in the caller to the end until
// the operations table exists (core PR 3–4); the commit waits, bounded, for its own cache refresh.
import { refreshTimeoutMs, settleCommitted } from '../../operations/content-operation.js';
import { openPublisherFor } from '../../operations/site-publishers.js';
import type { PublishProgress } from '../../publish/index.js';
import { refusal } from '../errors.js';
import { type Grant, membershipFor } from '../grants.js';
import { roleAllows } from '../permissions.js';
import { operationResult } from '../operation-result.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { credentialedSite } from '../sites/settings.js';
import type { migrationCommitInput, migrationPrepareInput } from './schemas.js';
import type { z } from 'zod';

/** `onProgress`: the publisher's progress events (the pages built, for `code.deploy`). */
export async function prepareMigration(
  runtime: CoreRuntime,
  site: CoreSite,
  grant: Grant,
  input: z.output<typeof migrationPrepareInput>,
  onProgress?: (event: PublishProgress) => void,
) {
  const config = await credentialedSite(runtime, site.id);
  const opened = await openPublisherFor(config, {
    content: 'pinned',
    contentFolder: runtime.contentFolder,
    ...(onProgress ? { onProgress } : {}),
  });
  try {
    const result = await opened.publisher.prepareMigration({
      codeRelease: input.code,
      add: input.add ?? [],
      remove: input.remove ?? [],
      ...(input.collections ? { collections: input.collections } : {}),
      ...(input.sourceRevision ? { sourceRevision: input.sourceRevision } : {}),
      ...(opened.inputs ? { inputs: opened.inputs } : {}),
      requestedBy: grant.principal,
    });
    return operationResult(result, { scrub: scrubberFor(site.privateValues), live: false, warnings: opened.warnings });
  } finally {
    await opened.close();
  }
}

const NEW_DATA =
  'New data of a collection goes live only with the right to publish. Name no collection, or ask for it.';

export async function commitMigration(
  runtime: CoreRuntime,
  site: CoreSite,
  grant: Grant,
  input: z.output<typeof migrationCommitInput>,
) {
  const config = await credentialedSite(runtime, site.id);
  const opened = await openPublisherFor(config, { content: 'none' });
  try {
    // The release ID names its code for good, so a matching preview is a matching pair; the
    // publisher checks the preview again under its lock.
    const current = await opened.publisher.previewVersion();
    if (current?.site_release !== input.expect.preview)
      throw refusal(
        'PUBLISH_PREVIEW_CHANGED',
        'conflict',
        'The preview changed since it was reviewed. Live is unchanged.',
      );
    if (current.code_release !== input.expect.code)
      throw refusal(
        'PUBLISH_CODE_CHANGED',
        'conflict',
        'The preview was built with other code than the one reviewed. Live is unchanged.',
      );
    const member = membershipFor(grant, site);
    const mayPublish = grant.installation || !!(member && roleAllows(member.role, member.live, 'publish.live'));
    if (input.collections && !mayPublish) throw refusal('ROLE_FORBIDS', 'forbidden', NEW_DATA);
    const result = await opened.publisher.commitMigration({
      preview: input.expect.preview,
      requestedBy: grant.principal,
      mayPublishRedirects: mayPublish,
      ...(input.collections ? { collections: input.collections } : {}),
      ...(input.acceptRedirectOmissions ? { acceptRedirectOmissions: true } : {}),
      ...(input.sequence !== undefined ? { sequence: input.sequence } : {}),
    });
    const settled =
      result.state === 'committed'
        ? await settleCommitted(opened.publisher, result, refreshTimeoutMs(config))
        : { result, refresh: null };
    return operationResult(settled.result, {
      scrub: scrubberFor(site.privateValues),
      live: true,
      refresh: settled.refresh,
    });
  } finally {
    await opened.close();
  }
}
