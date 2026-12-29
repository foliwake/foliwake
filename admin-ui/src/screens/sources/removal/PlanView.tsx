// The plan of a removal in plain words: what goes, what stays, the warnings, and what stands in the way with its pages.
import type { ReactNode } from 'react';

import type { RemovalRefusal, RemovalWarning, RemovePlan } from '../../../api/source-removal-types';
import { siteHash } from '../../../routes';
import { isRepair } from './removal-run';
import { goesLines, quoted, staysLines, takenOutText } from './removal-texts';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { linkClass, monoClass } from '@/lib/classes';

function Lines({ title, lines, testId }: { title: string; lines: readonly string[]; testId: string }) {
  return (
    <section className="grid gap-1" data-testid={testId}>
      <h3>{title}</h3>
      <ul className="grid list-disc gap-1 pl-5 wrap-anywhere">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  );
}

/** The warnings, in the server's words. */
export function Warnings({ warnings }: { warnings: readonly RemovalWarning[] }) {
  if (warnings.length === 0) return null;
  return (
    <Alert variant="warning" data-testid="removal-warnings">
      <AlertDescription className="wrap-anywhere">
        {warnings.map(({ code, message }) => (
          <p key={code} data-code={code}>
            {message}
          </p>
        ))}
      </AlertDescription>
    </Alert>
  );
}

function RefusedPages({ site, refusal }: { site: string; refusal: RemovalRefusal }) {
  if (refusal.pages.length === 0) return null;
  return (
    <ul className="grid gap-1" data-testid="removal-pages">
      {refusal.pages.map(({ id, path }) => (
        <li key={id}>
          <a className={linkClass} href={siteHash(site, 'pages', id)}>
            {path}
          </a>{' '}
          <span className={monoClass}>{id}</span>
        </li>
      ))}
      {refusal.more > 0 ? <li>and {refusal.more} more</li> : null}
    </ul>
  );
}

/** Every reason against it, each with its pages and the way out. */
export function Refusals({ plan }: { plan: RemovePlan }) {
  return (
    <ul className="grid gap-3" data-testid="removal-refusals">
      {plan.refusals.map((refusal) => (
        <li key={refusal.code} className="grid gap-1.5 rounded-lg border p-3 wrap-anywhere" data-code={refusal.code}>
          <p>{refusal.message}</p>
          <RefusedPages site={plan.site} refusal={refusal} />
        </li>
      ))}
    </ul>
  );
}

function RepairPlan({ plan }: { plan: RemovePlan }) {
  return (
    <div className="grid gap-2 wrap-anywhere" data-testid="removal-repair">
      <p>
        This site has lost removals that were made before: <strong>{quoted(plan.expect.repair)}</strong>.
      </p>
      <p>
        <strong>This is a repair, not a removal.</strong> Only these earlier removals are written back. Afterwards the
        plan of {quoted([plan.source])} is read again, and you are asked about it on its own.
      </p>
      <Warnings warnings={plan.warnings} />
    </div>
  );
}

/** `lead`: why it is shown, before the plan itself. */
export function PlanView({ plan, lead }: { plan: RemovePlan; lead?: ReactNode }) {
  if (isRepair(plan)) {
    return (
      <>
        {lead}
        <RepairPlan plan={plan} />
      </>
    );
  }
  const takenOut = takenOutText(plan);
  return (
    <div className="grid gap-3" data-testid="removal-plan">
      {lead}
      {takenOut ? <p className="wrap-anywhere">{takenOut}</p> : null}
      <Lines title="What goes" lines={goesLines(plan)} testId="removal-goes" />
      <Lines title="What stays" lines={staysLines(plan)} testId="removal-stays" />
      <Warnings warnings={plan.warnings} />
    </div>
  );
}
