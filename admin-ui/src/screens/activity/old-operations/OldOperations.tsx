// Around the Activity list, for the installation's owner only: above it the decision that is carried out, one quiet
// line when the server counted long lists of old operations, or when something keeps them from going; below it what was
// decided, and the last removal. Nothing opens by itself.
import { type ReactNode, type Ref, useRef, useState } from 'react';

import type { DetailsProblem, FinishableOperation, OperationDetailsView } from '../../../api/operation-details';
import { RecoverAction } from '../../../recovery/RecoverAction';
import type { RecoveryTarget } from '../../../recovery/target';
import { type LatestChoice, isAwaited, isRunning } from './follow-decision';
import { OldOperationsDialog } from './OldOperationsDialog';
import { useFocusAfterDialog } from './use-after-dialog';
import { useChangedBasis, useDecision } from './use-decision';
import { useOldOperations } from './use-old-operations';
import { useRemovalEnd } from './use-removal-end';
import { dueText, lineText, problemText, settingText } from './words';

import { Spinner } from '@/components/spinner';
import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const targetOf = (finish: FinishableOperation): RecoveryTarget =>
  finish.kind === 'operation' ? finish : { ...finish, operation: finish.id };

function ProblemLine({ siteId, problem, reload }: { siteId: string; problem: DetailsProblem; reload: () => void }) {
  return (
    <div className="grid gap-2 text-sm" data-testid="old-operations-problem" data-kind={problem.kind}>
      <p className="wrap-anywhere">{problemText(problem)}</p>
      {problem.finish ? <RecoverAction siteId={siteId} target={targetOf(problem.finish)} onSettled={reload} /> : null}
    </div>
  );
}

function OpenButton({ onOpen, children }: { onOpen: () => void; children: string }) {
  return (
    <button type="button" className={textButtonClass} onClick={onOpen} data-testid="old-operations-open">
      {children}
    </button>
  );
}

/** `onOpen` null: a decision runs, and there is nothing to choose until it has ended. */
interface LineProps {
  view: OperationDetailsView;
  onOpen: (() => void) | null;
}

function DueLine({ view, onOpen }: LineProps) {
  const text = dueText(view);
  if (text === null) return null;
  return (
    <p className="text-muted-foreground text-sm" data-testid="old-operations-due">
      {text} {onOpen ? <OpenButton onOpen={onOpen}>Decide…</OpenButton> : null}
    </p>
  );
}

/** A line that is always there for a screen reader, which then says what comes into it. */
function LiveLine({
  line,
  testId,
  className,
  children,
}: {
  line: Ref<HTMLDivElement>;
  testId: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <div
      ref={line}
      role="status"
      tabIndex={-1}
      className={cn('text-muted-foreground', className, children === null && 'sr-only')}
      data-testid={children === null ? undefined : testId}
    >
      {children}
    </div>
  );
}

function DecisionText({ runs, children }: { runs: boolean; children: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {runs ? <Spinner /> : null}
      <span>{children}</span>
    </span>
  );
}

function SettingText({ view, onOpen }: LineProps) {
  const canChange = view.due === null && view.keepDays.value !== 'forever';
  return (
    <>
      {settingText(view)} {canChange && onOpen ? <OpenButton onOpen={onOpen}>Change…</OpenButton> : null}
    </>
  );
}

export interface OldOperationsProps {
  siteId: string;
  /** A removal has ended: the operations are to be read again. */
  onRemoved: () => void;
  children: ReactNode;
}

export function OldOperations({ siteId, onRemoved, children }: OldOperationsProps) {
  const [latest, setLatest] = useState<LatestChoice | null>(null);
  const { view, reload } = useOldOperations(siteId, isAwaited(latest));
  const earlier = view?.decision?.since ?? null;
  const { dialog, open, close, choose, readAgain } = useDecision(siteId, { reload, setLatest, earlier });
  const decisionLine = useRef<HTMLDivElement>(null);
  const settingLine = useRef<HTMLDivElement>(null);
  const runs = isRunning(view?.decision ?? null);
  const isBusy = runs || isAwaited(latest);
  useFocusAfterDialog({ isOpen: dialog.isOpen, view, isBusy, lines: [decisionLine, settingLine] });
  useRemovalEnd(view, onRemoved);
  useChangedBasis(view, dialog, isBusy, readAgain);

  const closeAndRead = () => {
    close();
    reload();
  };
  const onOpen = isBusy ? null : open;
  const decided = lineText(view?.decision ?? null, latest);
  const hasSetting = view !== null && settingText(view) !== null;
  return (
    <div className="grid gap-3">
      <LiveLine line={decisionLine} testId="old-operations-decision" className="text-sm">
        {decided ? <DecisionText runs={isBusy}>{decided}</DecisionText> : null}
      </LiveLine>
      {view?.problem ? <ProblemLine siteId={siteId} problem={view.problem} reload={reload} /> : null}
      {view ? <DueLine view={view} onOpen={onOpen} /> : null}
      {children}
      <LiveLine line={settingLine} testId="old-operations-setting" className="text-xs">
        {hasSetting ? <SettingText view={view} onOpen={onOpen} /> : null}
      </LiveLine>
      {dialog.isOpen ? (
        <OldOperationsDialog
          dialog={dialog}
          sent={isAwaited(latest) ? (latest?.choice ?? null) : null}
          running={isBusy ? decided : null}
          onChoose={(choice) => void choose(choice)}
          onClose={closeAndRead}
        />
      ) : null}
    </div>
  );
}
