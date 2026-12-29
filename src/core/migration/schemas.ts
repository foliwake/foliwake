// The contracts of `migration.prepare` and `migration.commit`: every page of a site rebuilt
// against prepared code as its preview, and that reviewed pair made live as one site release.
// The answer is the operation result (src/core/operation-result.ts).
import { z } from 'zod';

import { isValidId } from '../../content/paths.js';
import { codeReleaseId, sequence, siteId, siteReleaseId, sourceRevision } from '../release-ids.js';

const pageIds = z.array(z.string().refine((value) => isValidId(value))).max(10000);

export const migrationPrepareInput = z.strictObject({
  site: siteId,
  /** The prepared code release every page is rebuilt against. */
  code: codeReleaseId,
  /** The commit the code was prepared from, recorded with the preview (default: its only known one). */
  sourceRevision: sourceRevision.optional(),
  /** Pages in the sources that are not live and join the site with it. */
  add: pageIds.optional(),
  /** Live pages that leave the site with it. */
  remove: pageIds.optional(),
});

export const migrationCommitInput = z.strictObject({
  acceptRedirectOmissions: z.boolean().optional(),
  site: siteId,
  /** The preview and its code as reviewed: anything else is refused. */
  expect: z.strictObject({ preview: siteReleaseId, code: codeReleaseId }),
  /** Deployment ordering: an older one than live code's is refused as superseded. */
  sequence: sequence.optional(),
});
