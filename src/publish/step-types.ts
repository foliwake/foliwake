// The types of the publisher's shared steps, as index.ts builds them from their factories, so that an
// operation module names exactly the steps it uses: `Pick<PublisherSteps, 'guarded' | 'terminal'>`.
import type { redirectSteps } from './redirect-steps.js';
import type { CompilationCode } from './compilation-code.js';
import type { dataLimit } from './data-limit.js';
import type { catalogFileChecks } from './catalog-file-checks.js';
import type { publicFiles } from './public-files.js';
import type { PublishIntent } from './db.js';
import type { indexBuilds, indexObjects } from './index-steps.js';
import type { intentCreation, intentEvents, intentResults } from './intent-lifecycle.js';
import type { LiveCodeCheck } from './live-code.js';
import type { liveStateSteps } from './live-state.js';
import type { PublishResult } from './publisher-types.js';
import type { boundedUploads, writeReceipts } from './receipts.js';
import type { languageLinkSteps } from './language-links.js';
import type { liveLookupSteps } from './live-lookups.js';
import type { lookupObjects } from './lookup-objects.js';
import type { lookupCode } from './lookup-code.js';
import type { lookupSelection } from './lookup-selection.js';
import type { previewLookups } from './lookup-steps.js';
import type { sitemapSteps } from './sitemap-steps.js';
import type { UploadSession } from './upload-session.js';

export type PublisherSteps = ReturnType<typeof intentResults> &
  ReturnType<typeof intentEvents> &
  ReturnType<typeof intentCreation> &
  ReturnType<typeof liveStateSteps> &
  ReturnType<typeof writeReceipts> &
  ReturnType<typeof boundedUploads> &
  ReturnType<typeof redirectSteps> &
  ReturnType<typeof indexBuilds> &
  ReturnType<typeof indexObjects> &
  ReturnType<typeof sitemapSteps> &
  ReturnType<typeof lookupCode> &
  ReturnType<typeof previewLookups> &
  ReturnType<typeof liveLookupSteps> &
  ReturnType<typeof lookupObjects> &
  ReturnType<typeof lookupSelection> &
  ReturnType<typeof languageLinkSteps> &
  ReturnType<typeof dataLimit> &
  ReturnType<typeof publicFiles> &
  ReturnType<typeof catalogFileChecks> &
  CompilationCode & {
    uploadSession: (expected?: ReadonlySet<string>) => UploadSession;
    /** FOLIWAKE_VERIFY_EXISTING=1 (verifyExisting): existing objects are read back, never proved by an ETag. */
    verifyExisting: boolean;
    liveCode: LiveCodeCheck;
    commitLoop: (intent: PublishIntent) => Promise<PublishResult>;
  };
