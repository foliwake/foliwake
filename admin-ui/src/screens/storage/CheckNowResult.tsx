// What "Check now" found, under the facts: a short line when the storage passed (Stored and Last check
// already show the new count and time), the steps when it did not, and a refusal of the check itself.
import type { CheckNow } from './use-storage-summary';
import { ProbeSteps } from './ProbeSteps';

import { codeClass } from '@/lib/classes';

const BOX = 'grid gap-3 rounded-lg border p-4 text-sm';

export function CheckNowResult({ check }: { check: CheckNow }) {
  if (check.state === 'failed') {
    return (
      <div className={`${BOX} border-destructive/40`} role="alert" data-testid="storage-check-result" data-ok="false">
        <p className="font-semibold">The check could not run</p>
        <p>{check.message}</p>
      </div>
    );
  }
  if (check.state !== 'done') return null;
  const { result } = check;
  if (result.ok) {
    return (
      <p className="text-success text-sm" role="status" data-testid="storage-check-result" data-ok="true">
        Checked just now: the storage can be read and written, and the test files are gone.
      </p>
    );
  }
  return (
    <div className={`${BOX} border-destructive/40`} role="alert" data-testid="storage-check-result" data-ok="false">
      <p className="font-semibold">The check found a problem</p>
      <ProbeSteps steps={result.steps} kind={result.kind} />
      {result.leftover?.length ? (
        <p className="text-muted-foreground">
          Test files still there:{' '}
          {result.leftover.map((key) => (
            <code key={key} className={`${codeClass} mr-1`}>
              {key}
            </code>
          ))}
        </p>
      ) : null}
    </div>
  );
}
