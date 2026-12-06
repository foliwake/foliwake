// The steps of a storage check as a list: each with its mark, a status word for screen readers, core's
// fixed text and, when the storage refused, its HTTP status and error code (never its own words).
import { Check, X } from 'lucide-react';

import type { ProbeStep, StorageKind } from '../../api/storage-types';
import { providerLine, STEP_NAME, stepWord } from './move/check-texts';

import { cn } from '@/lib/utils';

function Mark({ step }: { step: ProbeStep }) {
  if (step.ok === true) return <Check className="text-success mt-0.5 size-4 shrink-0" aria-hidden="true" />;
  if (step.ok === false) return <X className="text-destructive mt-0.5 size-4 shrink-0" aria-hidden="true" />;
  return (
    <span className="border-muted-foreground/60 mt-1.5 ml-1 size-2 shrink-0 rounded-full border" aria-hidden="true" />
  );
}

function StepItem({ step, kind }: { step: ProbeStep; kind: StorageKind }) {
  const provider = providerLine(step, kind);
  return (
    <li className="flex items-start gap-2" data-step={step.id} data-ok={String(step.ok)}>
      <Mark step={step} />
      <span className={cn('grid gap-0.5', step.ok === null && 'text-muted-foreground')}>
        <span>
          <span className="sr-only">{stepWord(step)}: </span>
          <span className="font-medium">{STEP_NAME[step.id]}.</span> {step.message}
        </span>
        {provider ? <span className="text-muted-foreground text-xs">{provider}</span> : null}
      </span>
    </li>
  );
}

export function ProbeSteps({ steps, kind }: { steps: ProbeStep[]; kind: StorageKind }) {
  return (
    <ul className="grid gap-2 text-sm" data-testid="probe-steps">
      {steps.map((step) => (
        <StepItem key={step.id} step={step} kind={kind} />
      ))}
    </ul>
  );
}
