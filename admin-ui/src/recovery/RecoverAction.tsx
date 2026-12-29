// «Finish it»: one button for whatever stopped halfway, wherever the dashboard says so. It says what it does,
// asks before live may change (RecoveryConfirm.tsx), shows that it runs and what came of it, all in one place.
// Core decides who may (`preview`); others read who can. What cannot be finished from here keeps its command.
import { useEffect, useRef, useState } from 'react';

import { useCore } from '../screens/live-change/use-live-change';
import { type Outcome, commitOutcome, mayRetry } from './outcome';
import { RecoveryConfirm } from './RecoveryConfirm';
import { type RecoveryTarget, commitOf, isOpen, keyOf } from './target';
import { useFocusKept } from './use-focus-kept';
import { type RecoveryView, useRecovery } from './use-recovery';
import { HINT, RUNNING, WHO_MAY } from './words';

import { Spinner } from '@/components/spinner';
import { Button } from '@/components/ui/button';
import { codeClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

type Standing = { step: 'reading' } | { step: 'open' } | { step: 'settled'; outcome: Outcome };

/** Whether there is still something to finish: only a `commit` has to be looked up, the others say so themselves. */
function useStanding(siteId: string, target: RecoveryTarget): Standing {
  const core = useCore();
  const [standing, setStanding] = useState<Standing>({ step: target.kind === 'commit' ? 'reading' : 'open' });
  const key = keyOf(target);
  useEffect(() => {
    if (target.kind !== 'commit') return undefined;
    let mounted = true;
    const read = async (): Promise<Standing> => {
      const status = await core.engineStatus(siteId);
      const commit = commitOf(status, target);
      if (commit && isOpen(commit)) return { step: 'open' };
      return { step: 'settled', outcome: commitOutcome(status, target, false) };
    };
    // Not readable: the button is offered, and says itself why it cannot finish.
    read()
      .catch((): Standing => ({ step: 'open' }))
      .then((next) => mounted && setStanding(next));
    return () => {
      mounted = false;
    };
    // The key names the target; the object is made anew on every render.
  }, [core, siteId, key]);
  return standing;
}

/** Whether the role may run a recovery; null until read. Not readable: the server decides when it is asked. */
function useMayFinish(siteId: string): boolean | null {
  const core = useCore();
  const [may, setMay] = useState<boolean | null>(null);
  useEffect(() => {
    let mounted = true;
    core
      .access(siteId)
      .then(({ actions }) => actions.preview !== false)
      .catch(() => true)
      .then((allowed) => mounted && setMay(allowed));
    return () => {
      mounted = false;
    };
  }, [core, siteId]);
  return may;
}

/** Why only a person at the server can help when the site stays in use, and what to run there. */
function BusyAdvice() {
  return (
    <p className="text-muted-foreground" data-testid="recover-command">
      If nothing is running, whatever used the site was stopped somewhere this server cannot check, for example on
      another computer or in a container that was replaced. Taking the site from it is not safe from here: whoever runs
      the server makes sure it is gone, then runs{' '}
      <code className={codeClass}>foliwake operation recover --break-lock --wait</code> there.
    </p>
  );
}

function Result({ outcome }: { outcome: Outcome }) {
  return (
    <div className="grid gap-1" data-testid="recover-result" data-outcome={outcome.kind} data-focus tabIndex={-1}>
      <p className={mayRetry(outcome) ? 'text-destructive font-medium' : 'font-medium'}>{outcome.text}</p>
      {outcome.next ? <p>{outcome.next}</p> : null}
      {outcome.kind === 'busy' ? <BusyAdvice /> : null}
    </div>
  );
}

function StatusLine({ target, view }: { target: RecoveryTarget; view: RecoveryView }) {
  const { mine, othersRun } = view;
  if (mine.step === 'ended') return <Result outcome={mine.outcome} />;
  if (mine.step === 'running') return <p>{RUNNING[target.kind]}</p>;
  if (mine.step === 'checking') return <p>Looking at what stopped…</p>;
  if (othersRun) return <p className="text-muted-foreground">Something else of this website is being finished now.</p>;
  return null;
}

function FinishButton({ target, view, onPress }: { target: RecoveryTarget; view: RecoveryView; onPress: () => void }) {
  const { mine, othersRun, recovery } = view;
  const works = mine.step === 'running' || mine.step === 'checking';
  const blocked = works || othersRun;
  const press = () => {
    if (blocked) return;
    onPress();
    void recovery.start(target);
  };
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="w-fit aria-disabled:cursor-default aria-disabled:opacity-60 pointer-coarse:min-h-11 max-md:min-h-11"
      data-testid="recover-button"
      // Not `disabled`: the keyboard stays on it while it works.
      aria-disabled={blocked || undefined}
      onClick={press}
    >
      {works ? <Spinner /> : null}
      {works ? 'Finishing…' : 'Finish it'}
    </Button>
  );
}

export interface RecoverActionProps {
  siteId: string;
  target: RecoveryTarget;
  /** The place still says it stopped halfway; false: only a result that was asked for here is shown. */
  needed?: boolean;
  /** Reads the place's own state again, once a recovery ended. */
  onSettled: () => void;
  /** False inside a block that announces its changes itself (an Alert with a status role). */
  announces?: boolean;
  className?: string;
}

export function RecoverAction(props: RecoverActionProps) {
  const { siteId, target, needed = true, onSettled, announces = true, className } = props;
  const view = useRecovery(siteId, target);
  const standing = useStanding(siteId, target);
  const may = useMayFinish(siteId);
  const box = useRef<HTMLDivElement>(null);
  // Two places may show the same target: the question and the focus belong to the one that was pressed.
  const askedHere = useRef(false);
  const settled = useRef(onSettled);
  settled.current = onSettled;
  const { mine, recovery } = view;
  const ended = mine.step === 'ended' ? mine.outcome : null;
  useFocusKept(box, mine.step, askedHere);
  useEffect(() => {
    if (ended) settled.current();
  }, [ended]);

  if (mine.step === 'ready' && (may === null || standing.step === 'reading')) return null;
  if (mine.step === 'ready' && !needed) return null;
  const known = mine.step === 'ready' && standing.step === 'settled' ? standing.outcome : null;
  const offers = may !== false && !known && (ended ? mayRetry(ended) : true);
  return (
    <div
      ref={box}
      className={cn('grid min-w-0 gap-2 text-sm', className)}
      data-testid="recover-action"
      data-step={mine.step}
    >
      {offers && mine.step !== 'running' && !ended ? <p>{HINT[target.kind]}</p> : null}
      {may === false && !ended && !known ? <p data-testid="recover-who">{WHO_MAY}</p> : null}
      {offers ? <FinishButton target={target} view={view} onPress={() => (askedHere.current = true)} /> : null}
      <div role={announces ? 'status' : undefined}>
        {known ? <Result outcome={known} /> : <StatusLine target={target} view={view} />}
      </div>
      {mine.step === 'confirm' && askedHere.current ? (
        <RecoveryConfirm
          goesLive={mine.goesLive}
          onConfirm={() => void recovery.confirm()}
          onCancel={recovery.cancel}
        />
      ) : null}
    </div>
  );
}
