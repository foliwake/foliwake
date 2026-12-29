// «Finish it»: one button for whatever stopped halfway, wherever the dashboard says so. It says what it does,
// asks before live may change (RecoveryConfirm.tsx), shows that it runs and what came of it, all in one place.
// Core decides who may (`preview`); others read who can. What cannot be finished from here keeps its command.
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { useCore } from '../screens/live-change/use-live-change';
import { type Outcome, commitOutcome, isSettled, mayRetry, unreadOutcome } from './outcome';
import { RecoveryConfirm } from './RecoveryConfirm';
import { type RecoveryTarget, keyOf } from './target';
import { useFocusKept } from './use-focus-kept';
import { type RecoveryView, useRecovery } from './use-recovery';
import { HINT, RUNNING, WHO_MAY } from './words';

import { Spinner } from '@/components/spinner';
import { Button } from '@/components/ui/button';
import { codeClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

type Standing = { step: 'reading' } | { step: 'open' } | { step: 'known'; outcome: Outcome };

const READ_AGAIN_MS = 10_000;

/**
 * Whether there is still something to finish: only a `commit` has to be looked up, the others say so themselves.
 * While the engine's record cannot be read, that is said instead of a button, and it is read again.
 */
function useStanding(siteId: string, target: RecoveryTarget): Standing {
  const core = useCore();
  const [standing, setStanding] = useState<Standing>({ step: target.kind === 'commit' ? 'reading' : 'open' });
  const key = keyOf(target);
  useEffect(() => {
    if (target.kind !== 'commit') return undefined;
    let timer: number | undefined;
    let mounted = true;
    const read = async () => {
      const outcome = await core.engineStatus(siteId).then(
        (status) => commitOutcome(status, target),
        (error: unknown) => unreadOutcome(error instanceof Error ? error.message : String(error)),
      );
      if (!mounted) return;
      setStanding(mayRetry(outcome) ? { step: 'open' } : { step: 'known', outcome });
      if (outcome.kind === 'unread') timer = window.setTimeout(() => void read(), READ_AGAIN_MS);
    };
    void read();
    return () => {
      mounted = false;
      window.clearTimeout(timer);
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

/** What could not be read cannot be confirmed: a person at the server decides, knowing that live may change. */
function UnreadAdvice() {
  return (
    <p className="text-muted-foreground" data-testid="recover-command">
      On the server, <code className={codeClass}>foliwake operation recover --wait</code> finishes it without this
      question: whatever stopped on its way to live may then go live.
    </p>
  );
}

function Result({ outcome }: { outcome: Outcome }) {
  const isFailure = mayRetry(outcome) || outcome.kind === 'unread';
  return (
    <div
      className="grid min-w-0 gap-1 wrap-anywhere"
      data-testid="recover-result"
      data-outcome={outcome.kind}
      data-focus
      tabIndex={-1}
    >
      <p className={isFailure ? 'text-destructive font-medium' : 'font-medium'}>{outcome.text}</p>
      {outcome.next ? <p>{outcome.next}</p> : null}
      {outcome.kind === 'busy' ? <BusyAdvice /> : null}
      {outcome.kind === 'unread' ? <UnreadAdvice /> : null}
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

function FinishButton({ view }: { view: RecoveryView }) {
  const works = view.mine.step === 'running' || view.mine.step === 'checking';
  const blocked = works || view.othersRun;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="w-fit aria-disabled:cursor-default aria-disabled:opacity-60 pointer-coarse:min-h-11 max-md:min-h-11"
      data-testid="recover-button"
      // Not `disabled`: the keyboard stays on it while it works.
      aria-disabled={blocked || undefined}
      onClick={() => (blocked ? undefined : view.start())}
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
  /** What the place says about it until it is known what came of it: it goes then, for the result says it better. */
  title?: ReactNode;
  /** Reads the place's own state again, once a recovery ended. */
  onSettled: () => void;
  /** False inside a block that announces its changes itself (an Alert with a status role). */
  announces?: boolean;
  className?: string;
}

export function RecoverAction(props: RecoverActionProps) {
  const { siteId, target, needed = true, title = null, onSettled, announces = true, className } = props;
  const view = useRecovery(siteId, target);
  const standing = useStanding(siteId, target);
  const may = useMayFinish(siteId);
  const box = useRef<HTMLDivElement>(null);
  const settled = useRef(onSettled);
  settled.current = onSettled;
  const { mine, isHere, recovery } = view;
  const ended = mine.step === 'ended' ? mine.outcome : null;
  useFocusKept(box, mine.step, isHere);
  useEffect(() => {
    if (ended) settled.current();
  }, [ended]);

  const isReady = mine.step === 'ready';
  if (isReady && !needed) return null;
  if (isReady && (may === null || standing.step === 'reading')) return title;
  const known = isReady && standing.step === 'known' ? standing.outcome : null;
  const outcome = ended ?? known;
  const offers = may !== false && (outcome === null || mayRetry(outcome));
  return (
    <div
      ref={box}
      className={cn('grid min-w-0 gap-2 text-sm', className)}
      data-testid="recover-action"
      data-step={mine.step}
    >
      {outcome && isSettled(outcome) ? null : title}
      {offers && mine.step !== 'running' && !ended ? <p>{HINT[target.kind]}</p> : null}
      {may === false && !outcome ? <p data-testid="recover-who">{WHO_MAY}</p> : null}
      {offers ? <FinishButton view={view} /> : null}
      <div role={announces ? 'status' : undefined}>
        {known ? <Result outcome={known} /> : <StatusLine target={target} view={view} />}
      </div>
      {mine.step === 'confirm' && isHere ? (
        <RecoveryConfirm
          writes={mine.writes}
          isAgain={mine.isAgain}
          onConfirm={() => void recovery.confirm()}
          onCancel={recovery.cancel}
        />
      ) : null}
    </div>
  );
}
