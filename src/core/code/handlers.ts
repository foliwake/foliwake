// The work of `code.prepare`, `code.release` and `code.rollback`: the publisher's own operations.
import { isFreshSite } from '../../operations/site-creation.js';
import { publisherWork } from '../channels/publisher-work.js';
import type { Handler, Work, WorkContext } from '../operations/executor.js';
import { credentialedSite } from '../sites/settings.js';
import { withSiteCheckout } from './checkout.js';
import { ensureRevision } from './fetch-revision.js';
import { codePrepareInput, codeReleaseInput, codeRollbackInput } from './schemas.js';

/** Alone with the checkout: a preview that brings code replaces it, and makes release 1 as this does. */
export const codePrepareHandler: Handler = (work) =>
  withSiteCheckout(work.runtime, work.settings, () => prepareOrInitialize(work));

async function prepareOrInitialize(work: WorkContext): Promise<Work> {
  const input = codePrepareInput.parse(work.input);
  const { settings } = work;
  // A named commit must be on the deploy branch; fetched from the site's repository (./fetch-revision.ts).
  const named = input.rev;
  const fetched = (name: string) => ensureRevision(work.runtime, work.site, name, { deploy: true }, settings);
  const rev = named === undefined ? undefined : await fetched(named);
  // A site without a live release yet: its first code is release 1, code and no pages.
  if (await isFreshSite(await credentialedSite(work.runtime, work.site.id))) {
    return publisherWork(
      work,
      (publisher) => publisher.init({ requestedBy: work.principal, ...(rev === undefined ? {} : { rev }) }),
      { initialize: true, checkout: settings },
    );
  }
  return publisherWork(
    work,
    async (publisher) => {
      const result = await publisher.prepareCode({ requestedBy: work.principal, ...(rev === undefined ? {} : { rev }) });
      // The code's descriptor warnings are diagnostics of its files; an identical artifact is said so.
      return { ...result, diagnostics: [...(result.diagnostics ?? []), ...(result.warnings ?? [])], ...(result.created === false ? { message: 'Identical code was already prepared.' } : {}) };
    },
    { live: false, checkout: settings },
  );
}

export const codeReleaseHandler: Handler = (work) => {
  const { code, sourceRevision, sequence, expect } = codeReleaseInput.parse(work.input);
  return publisherWork(work, (publisher) => publisher.promoteCode({ codeRelease: code, sourceRevision: sourceRevision ?? null, requestedBy: work.principal, expectLive: expect.live, ...(sequence === undefined ? {} : { sequence }) }), { extra: { previousSiteRelease: expect.live } });
};

export const codeRollbackHandler: Handler = (work) => {
  const { to, expect } = codeRollbackInput.parse(work.input);
  return publisherWork(work, (publisher) => publisher.rollbackCode({ to, requestedBy: work.principal, expectLive: expect.live }), { extra: { previousSiteRelease: expect.live } });
};
