// Around the Activity list, for the installation's owner only: above it one quiet line when the long lists of old
// operations can go, or when something keeps them from going; below it what was decided, and the last removal.
// Nothing opens by itself.
import { type ReactNode, useState } from 'react';

import type { DetailsProblem, FinishableOperation, OperationDetailsView } from '../../../api/operation-details';
import { RecoverAction } from '../../../recovery/RecoverAction';
import type { RecoveryTarget } from '../../../recovery/target';
import { OldOperationsDialog } from './OldOperationsDialog';
import { useOldOperations } from './use-old-operations';
import { dueText, problemText, settingText } from './words';

import { Spinner } from '@/components/spinner';
import { textButtonClass } from '@/lib/classes';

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

function DueLine({ view, onOpen }: { view: OperationDetailsView; onOpen: () => void }) {
  const text = dueText(view);
  if (text === null) return null;
  return (
    <p className="text-muted-foreground text-sm" data-testid="old-operations-due">
      {text} <OpenButton onOpen={onOpen}>Decide…</OpenButton>
    </p>
  );
}

function SettingLine({ view, onOpen }: { view: OperationDetailsView; onOpen: () => void }) {
  const text = settingText(view);
  if (text === null) return null;
  const canChange = view.due === null && view.keepDays.value !== 'forever' && !view.isRemoving;
  return (
    <p className="text-muted-foreground text-xs" data-testid="old-operations-setting">
      {text}{' '}
      {view.isRemoving ? (
        <span className="inline-flex items-center gap-1.5" role="status">
          <Spinner /> Removing now…
        </span>
      ) : null}
      {canChange ? <OpenButton onOpen={onOpen}>Change…</OpenButton> : null}
    </p>
  );
}

export function OldOperations({ siteId, children }: { siteId: string; children: ReactNode }) {
  const { view, reload } = useOldOperations(siteId);
  const [isOpen, setOpen] = useState(false);
  const open = () => setOpen(true);
  const close = () => {
    setOpen(false);
    reload();
  };
  return (
    <div className="grid gap-3">
      {view?.problem ? <ProblemLine siteId={siteId} problem={view.problem} reload={reload} /> : null}
      {view ? <DueLine view={view} onOpen={open} /> : null}
      {children}
      {view ? <SettingLine view={view} onOpen={open} /> : null}
      {isOpen ? <OldOperationsDialog siteId={siteId} onClose={close} /> : null}
    </div>
  );
}
