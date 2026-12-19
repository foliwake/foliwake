// Step 3 of "Move storage…", Confirm: a recap (From, To, What, Meanwhile, After), the plan's warnings, the
// owner's choice to pause publishing for the whole move (off by default), and the site ID typed again.
// A refused start says core's fixed text; nothing was changed then.
import type { MoveStoragePlan } from '../../../api/storage-move-types';
import { TypedSiteId } from '../TypedSiteId';
import { amountText, meanwhileText, placeLine, placeName } from './plan-texts';
import type { MoveStart } from './use-move-plan';
import { PlanProblem } from './WhatMoves';

import { Note } from '@/components/note';
import { Checkbox } from '@/components/ui/checkbox';
import { reviewListClass } from '@/lib/classes';

interface ConfirmProps {
  plan: MoveStoragePlan;
  pausePublishing: boolean;
  typed: string;
  start: MoveStart;
  onPause: (pause: boolean) => void;
  onTyped: (typed: string) => void;
}

/** What the move copies; a move back copies only what the old copy lacks. */
function whatText(plan: MoveStoragePlan): string {
  const all = `Every release, older versions included: ${amountText(plan)}.`;
  return plan.ontoPrevious ? `${all} Only what the old copy lacks is copied: anything published since.` : all;
}

function Recap({ plan, pausePublishing }: { plan: MoveStoragePlan; pausePublishing: boolean }) {
  const rows: [string, string][] = [
    ['From', placeLine(plan.from)],
    ['To', placeLine(plan.to)],
    ['What', whatText(plan)],
    ['Meanwhile', meanwhileText(plan.site, pausePublishing)],
    ['After', `${plan.site} uses ${placeName(plan.to)}. The copy on ${placeName(plan.from)} is kept.`],
  ];
  return (
    <dl className={reviewListClass} data-testid="move-recap">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className="min-w-0 wrap-anywhere">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function PausePublishing({
  site,
  checked,
  onChange,
}: {
  site: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="grid gap-0.5 text-sm" data-testid="move-pause">
      <label className="flex min-h-11 w-fit cursor-pointer items-center gap-3 font-medium sm:min-h-6">
        <Checkbox
          className="max-sm:size-5"
          checked={checked}
          aria-describedby="move-pause-hint"
          onChange={(event) => onChange(event.target.checked)}
        />
        Pause publishing during the move
      </label>
      <p className="text-muted-foreground pl-7 max-sm:pl-8" id="move-pause-hint">
        Off: publishing goes on while the files copy; only the switch waits a moment. On: previews, publishing,
        rollbacks, code releases and branch previews of {site} wait until the move ends or is stopped.
      </p>
    </div>
  );
}

function StartRefused({ start }: { start: MoveStart }) {
  if (start.state !== 'refused') return null;
  return (
    <div
      className="bg-danger-surface rounded-md px-3.5 py-3 text-sm"
      role="alert"
      data-testid="move-start-refused"
      data-code={start.code}
    >
      <strong>The move did not start.</strong> {start.message}
    </div>
  );
}

export function Confirm({ plan, pausePublishing, typed, start, onPause, onTyped }: ConfirmProps) {
  return (
    <section className="grid gap-5" aria-label="Confirm" data-testid="move-step-confirm">
      <Recap plan={plan} pausePublishing={pausePublishing} />
      {plan.warnings.map((warning) => (
        <Note key={warning.code} title="Before you move:" warning>
          {warning.message}
        </Note>
      ))}
      <PausePublishing site={plan.site} checked={pausePublishing} onChange={onPause} />
      <PlanProblem plan={plan} />
      <TypedSiteId id="move-confirm-typed" site={plan.confirm} typed={typed} onTyped={onTyped} />
      <StartRefused start={start} />
    </section>
  );
}
