// The work of `channels.unpublish`, `channels.unpreview` and `channels.rollback`: the publisher's own
// operations, with the live (or, for unpreview, preview) release the request expected.
import { readSourceInputs } from '../../operations/source-inputs.js';
import { readManifest, readSelection } from '../../sources/snapshots.js';
import type { Handler } from '../operations/executor.js';
import { credentialedSite } from '../sites/settings.js';
import { publisherWork } from './publisher-work.js';
import { rollbackInput, unpreviewInput, unpublishInput } from './schemas.js';

export const unpublishHandler: Handler = async (work) => {
  const input = unpublishInput.parse(work.input);
  const { pages, expect, includeRedirects, acceptRedirectOmissions, redirectReview } = input;
  const changes = includeRedirects && expect.preview
    ? {
        includeRedirects,
        ...(redirectReview ? { redirectReview } : {}),
        expect: { preview: expect.preview },
        inputs: await readSourceInputs(await credentialedSite(work.runtime, work.site.id)),
        ...(acceptRedirectOmissions ? { acceptRedirectOmissions } : {}),
      }
    : {};
  return publisherWork(work, (publisher) =>
    publisher.unpublish({ pages, expectLive: expect.live, requestedBy: work.principal, ...changes }),
  );
};

/** A fixed text: the page is still in a source, so a preview of every page brings it back. */
const STILL_IN_SOURCE = 'A content source still has a file for this page (in its selected snapshot), so the next full preview brings the page back. Delete the file in the source, or exclude it with an `ignore` mapping rule, to keep it out.';

export const unpreviewHandler: Handler = async (work) => {
  const { path, expect } = unpreviewInput.parse(work.input);
  // Snapshot sources only: a working folder is read by the preview itself.
  const site = await credentialedSite(work.runtime, work.site.id);
  let stillInSource = false;
  for (const source of site.sources) {
    const selection = await readSelection(site, source.id);
    if (selection && (await readManifest(site, source.id, selection.snapshot)).items.some((item) => item.path === path)) stillInSource = true;
  }
  return publisherWork(work, (publisher) => publisher.unpreview({ path, expectPreview: expect.preview, requestedBy: work.principal }), stillInSource ? { extra: { warnings: [STILL_IN_SOURCE] } } : {});
};

export const rollbackHandler: Handler = (work) => {
  const { to, expect, acceptWiderSitemap = null } = rollbackInput.parse(work.input);
  const request = { to, expectLive: expect.live, requestedBy: work.principal, acceptWiderSitemap };
  const extra = { previousSiteRelease: expect.live };
  return publisherWork(work, (publisher) => publisher.rollback(request), { extra });
};
