// What the check of the source found: first what refuses the whole table, then the rows that are left out, each with
// its table, row and column, what is wrong and what to do. Notes are folded away. A cell is named, never shown.
import { useId } from 'react';

import type { ProblemKind, RedirectCheck, RedirectProblem } from '../../api/redirects-types';
import type { Paged } from './use-paged';
import type { CheckPage } from './use-redirects';
import { CoverageDetails } from './Coverage';
import { ShowMore } from './ShowMore';
import { CHECKED, KINDS, acceptedText, placeText, problemPlace, refusedText, skippedText, whatOf } from './words';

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

interface ProblemsProps {
  channel: 'live' | 'preview';
  check: Paged<RedirectProblem, CheckPage>;
}

function Found({ check }: { check: Paged<RedirectProblem, CheckPage> & { first: CheckPage } }) {
  const { first, rows } = check;
  const serious = rows.filter(({ kind }) => kind !== 'note');
  const notes = rows.filter(({ kind }) => kind === 'note');
  return (
    <>
      <Summary check={first.told} />
      {check.wasRestarted ? (
        <p className="text-muted-foreground text-sm">The source changed meanwhile. It was checked again.</p>
      ) : null}
      {serious.length > 0 ? <List problems={serious} /> : null}
      {notes.length > 0 ? (
        <details className={disclosureClass} data-testid="check-notes">
          <summary>Notes ({first.told.notes.toLocaleString('en-US')})</summary>
          <List problems={notes} />
        </details>
      ) : null}
      {check.failure === null ? null : <p className="text-destructive text-sm">{check.failure.message}</p>}
      <ShowMore
        shown={rows.length}
        total={check.total}
        hasMore={check.hasMore}
        isAdding={check.isAdding}
        noun="problems and notes"
        onMore={check.more}
      />
    </>
  );
}

export function Problems({ channel, check }: ProblemsProps) {
  const id = useId();
  const { first, failure } = check;
  return (
    <section className={panelClass} aria-labelledby={id} data-testid="redirects-problems">
      <div className="grid gap-1">
        <h2 id={id} className="font-semibold">
          The table in the source
        </h2>
        <p className="text-muted-foreground text-sm">
          As it is now, checked against the pages of {CHECKED[channel]}.
        </p>
      </div>
      {first === null && failure === null ? (
        <p role="status" className="text-muted-foreground text-sm">
          Checking the source…
        </p>
      ) : null}
      {first === null && failure !== null ? (
        <Note title="The source could not be checked." warning>
          {failure.message}
        </Note>
      ) : null}
      {first === null ? null : <Found check={{ ...check, first }} />}
    </section>
  );
}
