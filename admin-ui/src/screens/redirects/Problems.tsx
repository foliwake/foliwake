// What the check of the source found: first what refuses the whole table, then the rows that are left out, each with
// its table, row and column, what is wrong and what to do. Notes are folded away, and a folder rule of which nothing is
// wrong is no note. A cell is named, never shown.
import { useId } from 'react';

import type { ProblemKind, RedirectCheck, RedirectProblem } from '../../api/redirects-types';
import { CoverageDetails } from './Coverage';
import { ShowMore } from './ShowMore';
import type { Paged } from './use-paged';
import type { CheckPage } from './use-redirects';
import {
  CHECKED,
  KINDS,
  acceptedText,
  isRoutine,
  placeText,
  problemPlace,
  refusedText,
  skippedText,
  whatOf,
} from './words';

import { Note } from '@/components/note';
import { Badge } from '@/components/ui/badge';
import { disclosureClass, panelClass } from '@/lib/classes';

const TONES: Record<ProblemKind, 'danger' | 'warning' | 'neutral'> = {
  error: 'danger',
  omitted: 'warning',
  note: 'neutral',
};

function Problem({ problem }: { problem: RedirectProblem }) {
  const { kind, code, fix, related, coverage } = problem;
  return (
    <li className="grid gap-1 border-b py-2 last:border-0" data-testid="redirect-problem" data-code={code}>
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant={TONES[kind]}>{KINDS[kind]}</Badge>
        <span className="font-medium wrap-anywhere">{problemPlace(problem)}</span>
      </p>
      <p>
        {whatOf(code)}. <span className="text-muted-foreground">{fix}</span>
        {related ? <span className="text-muted-foreground"> See {placeText(related)}.</span> : null}
      </p>
      {coverage ? <CoverageDetails coverage={coverage} title="What it reaches" /> : null}
    </li>
  );
}

function List({ problems }: { problems: readonly RedirectProblem[] }) {
  return (
    <ul className="text-sm">
      {problems.map((problem, index) => (
        <Problem key={index} problem={problem} />
      ))}
    </ul>
  );
}

function Summary({ check }: { check: RedirectCheck }) {
  const skipped = skippedText(check);
  return (
    <>
      <div data-testid="check-said">
        {check.accepted ? (
          <p className="max-w-prose text-sm">{acceptedText(check)}</p>
        ) : (
          <Note title="The table is refused." warning>
            {refusedText(check)}
          </Note>
        )}
      </div>
      {check.message ? <p className="text-muted-foreground max-w-prose text-sm">{check.message}</p> : null}
      {skipped === null ? null : <p className="text-muted-foreground max-w-prose text-sm">{skipped}</p>}
    </>
  );
}

type Check = Paged<RedirectProblem, CheckPage>;

/**
 * The server lists the folder rules without a fault last, so when one of them is reached nothing of what is shown
 * here is left to read.
 */
function shownOf(check: Check) {
  const shown = check.rows.filter((problem) => !isRoutine(problem));
  const isAtRoutine = check.rows.length > shown.length;
  return { shown, hasMore: check.hasMore && !isAtRoutine };
}

function Notes({ notes, hasMore }: { notes: readonly RedirectProblem[]; hasMore: boolean }) {
  if (notes.length === 0) return null;
  return (
    <details className={disclosureClass} data-testid="check-notes">
      <summary>
        Notes ({notes.length.toLocaleString('en-US')}
        {hasMore ? ' and more' : ''})
      </summary>
      <List problems={notes} />
    </details>
  );
}

function Found({ check, told }: { check: Check; told: RedirectCheck }) {
  const { shown, hasMore } = shownOf(check);
  const serious = shown.filter(({ kind }) => kind !== 'note');
  return (
    <>
      <Summary check={told} />
      {check.wasRestarted ? (
        <p className="text-muted-foreground text-sm">The source changed meanwhile. It was checked again.</p>
      ) : null}
      {serious.length > 0 ? <List problems={serious} /> : null}
      <Notes notes={shown.filter(({ kind }) => kind === 'note')} hasMore={hasMore} />
      {check.addFailure === null ? null : <p className="text-destructive text-sm">{check.addFailure.message}</p>}
      <ShowMore
        shown={shown.length}
        total={null}
        hasMore={hasMore}
        isAdding={check.isAdding}
        noun="problems and notes"
        onMore={check.more}
      />
    </>
  );
}

export function Problems({ check }: { check: Check }) {
  const id = useId();
  const { first, failure, isReading } = check;
  const told = first?.told ?? null;
  return (
    <section className={panelClass} aria-labelledby={id} aria-busy={isReading} data-testid="redirects-problems">
      <div className="grid gap-1">
        <h2 id={id} className="font-semibold">
          The table in the source
        </h2>
        {first?.channel ? (
          <p className="text-muted-foreground text-sm">
            As it is now, checked against the pages of {CHECKED[first.channel]}.
          </p>
        ) : null}
      </div>
      {first === null && failure === null ? (
        <p role="status" className="text-muted-foreground text-sm">
          Checking the source…
        </p>
      ) : null}
      {failure === null ? null : (
        <Note title="The source could not be checked." warning>
          {failure.message}
        </Note>
      )}
      {told === null ? null : <Found check={check} told={told} />}
    </section>
  );
}
