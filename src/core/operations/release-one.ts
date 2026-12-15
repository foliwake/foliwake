// A preview that made release 1 of its site first (src/core/channels/preview-code.ts) changed live, whatever
// became of the preview itself: what its failure says, when it fails at once and when recovery finds it.
import type { PublishIntent } from '../../publish/db.js';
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

/** The error of a preview that failed after its release 1. */
export const afterReleaseOne = (error: CoreError): CoreError => ({ ...error, message: `${error.message} ${MADE}` });

/**
 * What recovery says of a preview from its intents: its own one decides. Only the one of release 1: the preview
 * was never started, and release 1 is live, undecided or was never made, as its intent proves.
 */
export function previewOutcome(
  intents: ReadonlyArray<PublishIntent | null>,
  outcomeOf: (intent: PublishIntent) => Outcome,
): Outcome | null {
  const last = intents.at(-1);
  const first = intents.find((intent) => intent?.kind === RELEASE_ONE);
  if (!last || !first) return null;
  const releaseOne = outcomeOf(first);
  if (last === first) return releaseOne.state === 'succeeded' ? { state: 'failed', error: NOT_BUILT } : releaseOne;
  const preview = outcomeOf(last);
  if (preview.state !== 'failed' || !preview.error) return preview;
  return { ...preview, error: afterReleaseOne(preview.error) };
}
