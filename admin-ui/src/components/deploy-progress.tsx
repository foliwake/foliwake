// The progress of a running `code deploy` on the Frontend page's «Deploying» card: "Step 2 of 5" and
// what it does now, as core records it (operations.list).
import type { CoreOperation } from '../api/core';
import { stepPosition } from '../core-operations';

/** "Step x of N · stage" of a running code deploy; nothing while core has reported neither. */
export function DeployProgress({ operation }: { operation: CoreOperation }) {
  const position = stepPosition(operation);
  const parts = [position ? `Step ${position.current} of ${position.total}` : null, operation.stage ?? null].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <p className="text-sm" data-testid="deploy-progress">
      {parts.join(' · ')}
    </p>
  );
}
