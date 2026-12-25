// Why a change is not saved, or not known to be, with what a person can do about it.
import { useEffect, useRef } from 'react';

import type { Changing } from './use-change';

import { Note } from '@/components/note';
import { textButtonClass } from '@/lib/classes';

const BUSY =
  'Another piece of work (a publish, a sync or another change) holds this site. Nothing was changed; try again in a ' +
  'moment.';

export function ChangeProblem({ changing, children }: { changing: Changing; children?: React.ReactNode }) {
  const { problem, isRunning, again } = changing;
  const ref = useRef<HTMLDivElement>(null);
  // It can come below the visible part of a drawer.
  useEffect(() => {
    // Newer browsers answer a promise, which is no clean-up of an effect.
    void ref.current?.scrollIntoView({ block: 'nearest' });
  }, [problem]);
  if (problem === null) return null;
  const isUnknown = problem.kind === 'unknown';
  const text = !isUnknown && problem.code === 'STATE_LOCKED' ? BUSY : problem.message;
  return (
    <div ref={ref} role="alert" data-testid="change-problem">
      <Note title={isUnknown ? 'It is not known yet whether this was saved.' : 'Not saved.'} warning>
        {text} {isUnknown ? 'Sending it again saves it once at most. ' : null}
        {children}
        {isUnknown || problem.retry ? (
          <button type="button" className={textButtonClass} disabled={isRunning} onClick={() => void again()}>
            {isUnknown ? 'Send it again' : 'Try again'}
          </button>
        ) : null}
      </Note>
    </div>
  );
}
