// The code a preview is compiled with. With `code`, the bundle it brings is checked out on the server and prepared
// as a code release. On a site that has no live release yet, created without code, that code becomes release 1
// first, code and no pages, as the first `code prepare` makes it. Without `code` live code is used, and on a site
// that has none the refusal says so.
import { refreshTimeoutMs, settleCommitted } from '../../operations/content-operation.js';
import { checkoutFromBundle } from '../../operations/site-creation.js';
import { bucketHasLive } from '../../sites/binding-records.js';
import { SiteBindingError, inspectBinding } from '../../sites/binding.js';
import type { CredentialedSite } from '../../sites/config.js';
import { ensureBucket, openStore } from '../../store/index.js';
import { withSiteCheckout } from '../code/checkout.js';
import { CoreFailure } from '../errors.js';
import { engineError } from '../operations/engine-errors.js';
import type { KeptCheckout } from '../runtime.js';
import type { WorkContext } from '../operations/executor.js';
import { SITE_NO_RELEASE } from '../operations/release-one.js';
import type { Outcome } from '../operations/table.js';
import { scrubberFor } from '../scrub.js';
import { previewBundle } from './preview-bundles.js';
import { outcomeOf } from './publisher-work.js';

interface PushedCode {
  commit: string;
  bundleId: string;
}

/** What the pages are compiled with (null: live code) and whether release 1 was made for it, or why not. */
export type PreviewCode = { compilationCode: string | null; releaseOne: boolean } | { refused: Outcome };

const LIVE_CODE = { compilationCode: null, releaseOne: false };

/** Why the pushed code was not prepared, as `code prepare` says it: the engine's code, category and reason. */
function notPrepared(work: WorkContext, code: string | null | undefined, message: string | null | undefined) {
  const reason = message ? `: ${scrubberFor(work.site.privateValues)(message)}` : '.';
  return engineError(code ?? 'CODE_PREPARE_FAILED', `The pushed code could not be prepared${reason}`);
}

/** Whether the site has a live release; refuses storage or a state folder that is not this site's. */
async function hasRelease(site: CredentialedSite): Promise<boolean> {
  const store = openStore(site.store);
  await ensureBucket(store, { create: false });
  const live = await bucketHasLive(store);
  await inspectBinding({ store, site, intent: live ? 'use' : 'init' });
  return live;
}

/** Release 1 of the site from the checked-out commit. Its code is live code then: the preview needs no other. */
async function makeReleaseOne(work: WorkContext, commit: string, checkout: KeptCheckout): Promise<PreviewCode> {
  work.stage('release-1');
  const publisher = await work.runtime.openPublisher(work.site.id, {
    initialize: true,
    checkout,
    linkIntent: (db, intent) => work.linkIntent(db, intent.operation_id),
  });
  try {
    const release = await publisher.init({ rev: commit, requestedBy: work.principal });
    const outcome = outcomeOf(release, scrubberFor(work.site.privateValues));
    if (outcome.state === 'unknown') return { refused: outcome };
    if (outcome.state !== 'succeeded') {
      return { refused: { ...outcome, error: notPrepared(work, release.code, release.message) } };
    }
    // What the wait leaves pending stays recorded, and recovery finishes it, as after every live change.
    if (outcome.delivery?.state === 'pending') {
      await settleCommitted(publisher, release, refreshTimeoutMs(work.settings), work.signal);
    }
    return { compilationCode: null, releaseOne: true };
  } finally {
    publisher.close();
  }
}

/** The commit as a code release; live code when it is that already. */
async function prepareRelease(work: WorkContext, commit: string, checkout: KeptCheckout): Promise<PreviewCode> {
  const publisher = await work.runtime.openPublisher(work.site.id, { checkout });
  try {
    const prepared = await publisher.prepareCode({ rev: commit, requestedBy: work.principal });
    if (prepared.state !== 'done' || !prepared.codeRelease) {
      throw new CoreFailure(notPrepared(work, prepared.code, prepared.message));
    }
    const live = (await publisher.status()).live;
    return prepared.codeRelease === live?.code_release
      ? LIVE_CODE
      : { compilationCode: prepared.codeRelease, releaseOne: false };
  } finally {
    publisher.close();
  }
}

/** The code a preview brings, prepared on the server. The bindings are checked before the checkout is replaced. */
export function pushedCode(work: WorkContext, site: CredentialedSite, code: PushedCode): Promise<PreviewCode> {
  work.stage('preparing-code');
  const bundle = previewBundle(site.stateDir, code.bundleId);
  return withSiteCheckout(work.runtime, site, async () => {
    const released = await hasRelease(site);
    await checkoutFromBundle({ codeRoot: site.codeRoot, bundle, commit: code.commit, repository: site.repository });
    return released ? prepareRelease(work, code.commit, site) : makeReleaseOne(work, code.commit, site);
  });
}

/**
 * The failure of a preview without code that was refused before the publisher recorded anything. A site without a
 * release is told as that. So is one that had no bindings then and is ready now: release 1 was made in between.
 * Storage or a state folder of another site is refused as that.
 */
export async function refusedBeforeRecord(site: CredentialedSite, error: unknown): Promise<unknown> {
  const released = await hasRelease(site);
  const unbound = error instanceof SiteBindingError && error.code === 'SITE_NOT_ADOPTED';
  return released && !unbound ? error : new CoreFailure(SITE_NO_RELEASE);
}
