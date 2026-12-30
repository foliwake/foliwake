// Whether a plan became what it is by the step that was sent, and by nothing else: only then does the yes to the plan
// before it count for the next step.
import type { RemovePlan } from '../../../api/source-removal-types';

/** The entry never comes back by a step; the revision of the settings changes only when the entry leaves them. */
function areSettingsOwn(before: RemovePlan, after: RemovePlan): boolean {
  if (after.inSettings && !before.inSettings) return false;
  const hasLeft = before.inSettings && !after.inSettings;
  return hasLeft || after.expect.revision === before.expect.revision;
}

const isSameRemoval = ({ retired }: RemovePlan, after: RemovePlan): boolean =>
  after.retired !== undefined && (retired === undefined || retired.at === after.retired.at);

/** `preview`: the release that the preview should have after the step. */
export function isOwnChange(before: RemovePlan, after: RemovePlan, preview: string | null): boolean {
  if (before.expect.repair.length > 0 || after.expect.repair.length > 0) return false;
  if (!isSameRemoval(before, after)) return false;
  return areSettingsOwn(before, after) && after.expect.preview === preview;
}
