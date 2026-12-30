// A preview and release 1 of its site (src/core/channels/preview-code.ts). A preview that made release 1 first changed
// live, whatever became of the preview itself; one without code on a site without release 1 has nothing to build on.
// Here is what each says, the same when it fails at once and when recovery finds it.
import type { PublishIntent } from '../../publish/db.js';
import type { IntentFacts } from '../../publish/intent-facts.js';
import type { CoreError } from '../errors.js';
import type { Outcome } from './table.js';

/** The kind of the publisher's record of release 1; a preview's own record is of the kind `preview`. */
const RELEASE_ONE = 'code_release';

const MADE = 'Release 1 of the site was made before that, from the code this preview brought (code, no pages).';

const NOT_BUILT: CoreError = {
  code: 'PREVIEW_INTERRUPTED',
  category: 'internal',
  retryable: true,
  message:
    'The preview stopped after it had made release 1 of the site (code, no pages), which is live. The pages were ' +
    'not previewed. Preview again: it goes on from release 1.',
};

/** A preview without code on a site that has no live release: nothing to build on, and the step that helps. */
export const SITE_NO_RELEASE: CoreError = {
  code: 'SITE_NO_RELEASE',
  category: 'refused',
  retryable: false,
  message:
    'This site has no release yet: it was created without code. Run `foliwake preview` in the project folder linked ' +
    'to the site, which sends its code and makes release 1, or `foliwake code prepare` where the server has the code.',
};

/**
 * Whether the publisher's record says that the preview found no live release. The running preview and recovery both
 * decide by it, never by the storage as it is now, where release 1 may have been made since. The same code with a
 * target is another case: the preview was built, and the record of the preview channel was gone when recovery looked
 * for it.
 */
export const foundNoRelease = (intent: IntentFacts): boolean =>
  intent.state === 'failed' && intent.error_code === 'PUBLISH_NOT_INITIALIZED' && !intent.target;

/** The error of a preview that failed after its release 1. */
export const afterReleaseOne = (error: CoreError): CoreError => ({ ...error, message: `${error.message} ${MADE}` });

/**
 * What recovery says of a preview from its intents: its own one decides. Only the one of release 1: the preview
 * was never started, and release 1 is live, undecided or was never made, as its intent proves. A preview
 * that found no live release says so from its own record: release 1 may have been made since. Null: an ordinary one.
 */
export function previewOutcome(
  intents: ReadonlyArray<PublishIntent | null>,
  outcomeOf: (intent: PublishIntent) => Outcome,
): Outcome | null {
  const last = intents.at(-1);
  const first = intents.find((intent) => intent?.kind === RELEASE_ONE);
  if (!last) return null;
  if (!first) return foundNoRelease(last) ? { state: 'failed', error: SITE_NO_RELEASE } : null;
  const releaseOne = outcomeOf(first);
  if (last === first) return releaseOne.state === 'succeeded' ? { state: 'failed', error: NOT_BUILT } : releaseOne;
  const preview = outcomeOf(last);
  if (preview.state !== 'failed' || !preview.error) return preview;
  return { ...preview, error: afterReleaseOne(preview.error) };
}
