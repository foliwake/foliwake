// The optional part of a settings form, folded away: a plugin's configuration shows its required fields
// first and the rest under «More settings», open when one of them has a value or a problem. Engine-owned,
// the same for every plugin (no provider-specific branches).
import { useEffect, useState, type ReactNode } from 'react';

import { hasValue, type FieldErrors } from './schema';

import { disclosureClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

/** Whether a field at `path` has a problem, itself or below it. */
export function hasError(errors: FieldErrors, path: string): boolean {
  return Object.keys(errors).some((key) => key === path || key.startsWith(`${path}.`));
}

/** True when an optional field should be visible: it has a value, or a problem to fix. */
export function needsShowing(value: unknown, errors: FieldErrors, path: string): boolean {
  return hasValue(value) || hasError(errors, path);
}

export function OptionalFields({
  label,
  count,
  open,
  testId,
  children,
}: {
  label: string;
  count: number;
  open: boolean;
  testId: string;
  children: ReactNode;
}) {
  // Opened by hand or by a value or problem, it stays open: clearing a field never folds it away under the cursor.
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) setShown(true);
  }, [open]);
  if (count === 0) return null;
  return (
    <details
      className={cn(disclosureClass, 'rounded-lg border p-4')}
      open={shown}
      onToggle={(event) => setShown(event.currentTarget.open)}
      data-testid={testId}
    >
      <summary>
        {label} ({count}, optional)
      </summary>
      {children}
    </details>
  );
}
