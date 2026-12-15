// The code a preview brings (`channels.preview` with `code`): its bundle is checked out on the server and
// prepared as a code release. On a site that has no live release yet, created without code, that code
// becomes release 1 first, code and no pages, as the first `code prepare` makes it.
import path from 'node:path';

import { refreshTimeoutMs, settleCommitted } from '../../operations/content-operation.js';
import { committedFact } from '../../operations/delivery.js';
import { bundleFile, checkoutFromBundle, isFreshSite } from '../../operations/site-creation.js';
import type { Publisher } from '../../publish/index.js';
import { withFileLock } from '../../shared/file-lock.js';
import type { CredentialedSite } from '../../sites/config.js';
import { refusal } from '../errors.js';
import type { WorkContext } from '../operations/executor.js';
import { scrubberFor } from '../scrub.js';

export const bundleDir = (stateDir: string): string => path.join(stateDir, 'preview-code');

interface PushedCode {
  commit: string;
  bundleId: string;
}

type Prepared = Pick<Awaited<ReturnType<Publisher['init']>>, 'code' | 'message'>;

/** Why the pushed code was not prepared: the engine's code and its reason (scrubbed), as `code prepare` says it. */
function notPrepared(work: WorkContext, prepared: Prepared) {
  const scrub = scrubberFor(work.site.privateValues);
  const reason = prepared.message ? `: ${scrub(prepared.message)}` : '.';
  return refusal(prepared.code ?? 'CODE_PREPARE_FAILED', 'refused', `The pushed code could not be prepared${reason}`);
}

/** Release 1 of the site from the checked-out commit. Its code is live code, so the preview needs no other. */
async function makeReleaseOne(work: WorkContext, commit: string): Promise<null> {
  work.stage('release-1');
  const publisher = await work.runtime.openPublisher(work.site.id, { initialize: true });
  try {
    const release = await publisher.init({ rev: commit, requestedBy: work.principal });
    const fact = committedFact(release);
    if (fact === 'commit_unknown') {
      const message = 'Whether release 1 of this site was made is not known yet; preview again.';
      throw refusal('COMMIT_UNKNOWN', 'unavailable', message);
    }
    if (fact === 'not_committed') throw notPrepared(work, release);
    // What the wait leaves pending stays recorded, and recovery finishes it, as after every live change.
    if (fact === 'refresh_pending') {
      await settleCommitted(publisher, release, refreshTimeoutMs(work.settings), work.signal);
    }
    return null;
  } finally {
    publisher.close();
  }
}

/** The commit as a code release: its id, or null when it is the live code already. */
async function prepareRelease(work: WorkContext, commit: string): Promise<string | null> {
  const publisher = await work.runtime.openPublisher(work.site.id, {});
  try {
    const prepared = await publisher.prepareCode({ rev: commit, requestedBy: work.principal });
    if (prepared.state !== 'done' || !prepared.codeRelease) throw notPrepared(work, prepared);
    const live = (await publisher.status()).live;
    return prepared.codeRelease !== live?.code_release ? prepared.codeRelease : null;
  } finally {
    publisher.close();
  }
}

/** The code release the preview compiles with, from the code it brings; null: the live code. */
export async function preparePushedCode(
  work: WorkContext,
  site: CredentialedSite,
  code: PushedCode,
): Promise<string | null> {
  work.stage('preparing-code');
  const bundle = bundleFile(bundleDir(site.stateDir), code.bundleId);
  const prepare = async () => {
    await checkoutFromBundle({ codeRoot: site.codeRoot, bundle, commit: code.commit, repository: site.repository });
    return (await isFreshSite(site)) ? makeReleaseOne(work, code.commit) : prepareRelease(work, code.commit);
  };
  // One checkout and preparation of a site at a time: another preview's would replace this checkout.
  return withFileLock(path.join(site.stateDir, 'checkout.lock'), prepare, { waitMs: 120_000 });
}

/** A preview without code needs live code: refused, with the step that makes it, while the site has no release. */
export async function requireLiveCode(site: CredentialedSite): Promise<void> {
  if (!(await isFreshSite(site))) return;
  const message =
    'This site has no release yet: it was created without code. Run `foliwake preview` in the project folder ' +
    'linked to the site, which sends its code and makes release 1, or `foliwake code prepare` where the ' +
    'server has the code.';
  throw refusal('SITE_NO_RELEASE', 'refused', message);
}
