// Problems for authors as a list, not a paragraph (a long text reads as a blob): grouped
// by page, one line per problem (✗ error, ⚠ note) with what to do under it, a link that opens the source
// in Drive when one is known, and the technical details (codes, the engine's text) folded away for support.
import type { ReactNode } from 'react';

import type { Problem } from '../api/types';
import { groupProblems, problemCount, problemMark } from '../../../src/shared/problem-groups';
import { whenPrepared } from '../screens/when';
import { codeClass, linkClass, monoClass } from '@/lib/classes';

/** `text with `code` spans`: backticks of the engine's plain texts as inline code. */
export function withCode(text: string): ReactNode[] {
  return text.split(/(`[^`]+`)/g).map((part, index) =>
    part.startsWith('`') && part.endsWith('`') && part.length > 1 ? (
      <code key={index} className={codeClass}>
        {part.slice(1, -1)}
      </code>
    ) : (
      part
    ),
  );
}

/** When a rate-limited source may be asked again (the engine's `retryAt` fact), in the viewer's time. */
function RetryAt({ problem }: { problem: Problem }) {
  const at = problem.facts.retryAt;
  if (typeof at !== 'string') return null;
  return (
    <span className="text-muted-foreground col-start-2 text-xs" data-testid="problem-retry-at">
      → Try again from {whenPrepared(at)}.
    </span>
  );
}

/** `4 problems` / `2 problems, 1 note`. */
export const problemSummary = (problems: readonly Problem[]): string => problemCount(problems);

export function ProblemList({ problems, support, testId = 'problem-list' }: { problems: readonly Problem[]; support?: ReactNode; testId?: string }) {
  const groups = groupProblems(problems);
  return (
    <div className="grid gap-3" data-testid={testId}>
      {groups.map((group) => (
        <section key={`${group.source ?? ''}\0${group.file ?? ''}`} className="grid gap-1" data-testid="problem-group">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="font-medium" title={group.file ?? undefined}>
              {group.label}
            </h3>
            {group.url ? (
              <a className={linkClass} href={group.url} target="_blank" rel="noreferrer" data-testid="problem-open">
                {group.problems.some((p) => p.facts.urlIs === 'source-folder') ? 'Open the source folder in Drive' : 'Open in Drive'}
              </a>
            ) : null}
          </div>
          {group.file && group.label !== group.file && !group.label.startsWith(`${group.file} `) ? <p className="text-muted-foreground text-xs wrap-anywhere">{group.file}</p> : null}
          <ul className="grid gap-1.5">
            {group.problems.map((problem, index) => (
              <li key={index} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-1" data-testid="problem" data-severity={problem.severity} data-code={problem.code}>
                <span aria-label={problem.severity === 'error' ? 'Error' : 'Note'} className={problem.severity === 'error' ? 'text-destructive' : 'text-warning'}>
                  {problemMark(problem)}
                </span>
                <span>
                  {problem.line !== null ? <span className="text-muted-foreground">line {problem.line}: </span> : null}
                  {withCode(problem.message)}
                </span>
                {problem.hint ? <span className="text-muted-foreground col-start-2 text-xs">→ {withCode(problem.hint)}</span> : null}
                <RetryAt problem={problem} />
              </li>
            ))}
          </ul>
        </section>
      ))}
      <details className="text-xs" data-testid="problem-support">
        <summary className="text-muted-foreground cursor-pointer">Details for support (codes, snapshot, time)</summary>
        <ul className="mt-1 grid gap-1">
          {problems.map((problem, index) => (
            <li key={index} className={monoClass}>
              {problem.code}
              {problem.file ? ` ${problem.file}${problem.line !== null ? `:${problem.line}` : ''}` : ''}
              {problem.details ? ` — ${problem.details}` : ''}
            </li>
          ))}
        </ul>
        {support ? <div className={`mt-1 ${monoClass}`}>{support}</div> : null}
      </details>
    </div>
  );
}
