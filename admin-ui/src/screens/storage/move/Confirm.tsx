// Step 3 of "Move storage…", Confirm: a recap (From, To, What, Meanwhile, After), the plan's warnings, the
// owner's choice to pause publishing for the whole move (off by default), and the site ID typed again.
// A refused start says core's fixed text; nothing was changed then.
import type { MoveStoragePlan } from '../../../api/storage-move-types';
import { amountText, meanwhileText, placeLine, placeName, typedMatches } from './plan-texts';
import type { MoveStart } from './use-move-plan';

import { ICON } from '@/components/icons';
import { Note } from '@/components/note';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { codeClass, reviewListClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

interface ConfirmProps {
  plan: MoveStoragePlan;
  pausePublishing: boolean;
  typed: string;
  start: MoveStart;
  onPause: (pause: boolean) => void;
  onTyped: (typed: string) => void;
}

function Recap({ plan, pausePublishing }: { plan: MoveStoragePlan; pausePublishing: boolean }) {
  const rows: [string, string][] = [
    ['From', placeLine(plan.from)],
    ['To', placeLine(plan.to)],
    ['What', `Every release, older versions included: ${amountText(plan)}.`],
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
    <div className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm" data-testid="move-pause">
      <Checkbox
        id="move-pause-publishing"
        className="mt-0.5 max-sm:size-5"
        checked={checked}
        aria-describedby="move-pause-hint"
        onChange={(event) => onChange(event.target.checked)}
      />
      <label htmlFor="move-pause-publishing" className="font-medium">
        Pause publishing during the move
      </label>
      <p className="text-muted-foreground col-start-2" id="move-pause-hint">
        Off: publishing goes on while the files copy; only the switch waits a moment. On: previews, publishing,
        rollbacks, code releases and branch previews of {site} wait until the move ends or is stopped.
      </p>
    </div>
  );
}

function TypedSiteId({ site, typed, onTyped }: { site: string; typed: string; onTyped: (v: string) => void }) {
  const ok = typedMatches(typed, site);
  return (
    <div className="grid gap-1.5 text-sm">
      <label htmlFor="move-confirm-typed" className="font-medium">
        Type <code className={codeClass}>{site}</code> to confirm
      </label>
      <Input
        id="move-confirm-typed"
        className="font-mono max-sm:h-11"
        value={typed}
        autoComplete="off"
        spellCheck={false}
        aria-describedby="move-confirm-hint"
        onChange={(event) => onTyped(event.target.value)}
      />
      <p
        className={cn('flex items-center gap-1.5', ok ? 'text-success' : 'text-muted-foreground')}
        id="move-confirm-hint"
      >
        {ok ? <ICON.check className="size-3.5" aria-hidden="true" /> : null}
        {ok ? 'Matches the site ID.' : 'The site ID, as in the address bar.'}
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
      <TypedSiteId site={plan.confirm} typed={typed} onTyped={onTyped} />
      <StartRefused start={start} />
    </section>
  );
}
