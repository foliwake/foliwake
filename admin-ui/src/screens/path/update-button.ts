// Card 1's one action, «Update preview»: its words, whether it can be pressed, and why not. Pure, like path-state.ts,
// which decides the state it goes by (test/admin-ui/path-state.test.js).
import { NOTHING_SENT_REASON, waitingForPush } from '../sources/cli-push';
import type { Step1, Step1State, StripInput } from './path-state';

/** Why no preview can be started now (null: it can). */
function previewBlockedBy(input: StripInput): string | null {
  if (input.unusable) return 'This site cannot prepare a preview now.';
  if (input.readFailed) return 'The site state could not be read.';
  if (input.runningPublish) return 'A publication is in progress.';
  // A source waiting for its first push has nothing to fetch: the preview would only fail on it.
  if (waitingForPush(input.sources).length > 0) return NOTHING_SENT_REASON;
  return null;
}

const UPDATE = 'Update preview';

/** «Update preview (N)» with the pages waiting, or «Build first preview» while there is no preview. */
function updateLabel(view: StripInput['view'], waiting: number): string {
  if (!view?.preview) return 'Build first preview';
  return waiting > 0 ? `${UPDATE} (${waiting})` : UPDATE;
}

interface ButtonInput {
  input: StripInput;
  state: Step1State;
  waiting: number;
  rebuild: boolean;
  notes: Step1['notes'];
  label: { short: string };
  /** Whether it is known which pages show older data. */
  isDataKnown: boolean;
}

/** Card 1's one action: «Update preview» (the one verb), with the count of waiting pages when known. */
export function step1Button({
  input,
  state,
  waiting,
  rebuild,
  notes,
  label,
  isDataKnown,
}: ButtonInput): Step1['button'] {
  const reason = previewBlockedBy(input);
  const counted = updateLabel(input.view, waiting);
  const take = (primary: boolean, disabled = reason !== null, why = reason): Step1['button'] => ({
    label: counted,
    kind: 'take',
    primary,
    disabled,
    reason: why,
  });
  if (state === 'running')
    return {
      label: 'Updating preview…',
      kind: 'take',
      primary: true,
      disabled: true,
      reason: 'The preview is being prepared.',
    };
  if (state === 'busy') return take(false, true, 'Already being fetched (CLI or another tab)…');
  if (rebuild) return { ...take(true), kind: 'rebuild' };
  if (waiting > 0) return take(true);
  // A source that cannot be checked (a local folder, CLI push) may hold edits nobody can count: the update
  // stays allowed.
  const uncounted = notes.some((n) => n.kind === 'unsupported' && n.code !== 'DISABLED');
  const isNothingNew = state === 'none' && !uncounted && isDataKnown;
  if (isNothingNew) return take(false, true, reason ?? `No new edits in ${label.short}`);
  // Not known (checking, unreachable, access, unsupported, or whether data changed): the update is allowed; it reads
  // and reports itself.
  return take(false);
}
