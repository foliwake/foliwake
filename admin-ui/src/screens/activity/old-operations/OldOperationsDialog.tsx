// Asks the owner of the installation about the long lists of old operations: the numbers, what a yes means, and two
// choices. Both approve something, so both stand in the dialog. While any decision about the site is carried out, both
// are off: closing the dialog then takes nothing back.
import { type ReactNode, useEffect, useRef } from 'react';

import type { DetailsChoice, DetailsNumbers } from '../../../api/operation-details';
import { byText, clockText, countText, meaningText, obstacleText, removableTotal, standingText } from './dialog-words';
import type { DialogState, SentChoice } from './use-decision';

import { CommandLine } from '@/components/command-line';
import { Modal } from '@/components/modal';
import { Spinner } from '@/components/spinner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { formatTime } from '@/lib/format';

const canRemove = ({ isOwnDatabase, report }: DetailsNumbers): boolean =>
  isOwnDatabase && report.blocked === null && report.cutOff !== null;

function WhatGoes() {
  return (
    <p>
      A sync keeps a list of all its items, and of the items that it read, kept and removed; a preview and a publication
      keep the details of the pages they prepared. Later they are not needed. When they are removed, the operations stay
      in Activity with their times and results, and a sync still says how long its lists were. Versions, undo and
      rollback stay too.
    </p>
  );
}

/**
 * Only where a removal can be chosen. Then it stands there also when nothing goes now: a yes lets lists go later, when
 * nobody is asked again.
 */
function Removal({ numbers }: { numbers: DetailsNumbers }) {
  return (
    <>
      <p data-testid="old-operations-warning">
        <strong>What is removed, now or later, cannot be brought back.</strong> Make a backup first. For a server in
        Docker:
      </p>
      <CommandLine command="foliwake docker backup" />
      <p>{meaningText(numbers)}</p>
    </>
  );
}

function Standing({ numbers }: { numbers: DetailsNumbers }) {
  const { approval } = numbers.report;
  if (approval === null) return null;
  return (
    <p data-testid="old-operations-standing">
      {standingText(numbers.report.keepDays.value, approval)} It was {byText(approval.by)} on {formatTime(approval.at)}.
      Your choice replaces it.
    </p>
  );
}

function Numbers({ numbers }: { numbers: DetailsNumbers }) {
  const obstacle = obstacleText(numbers);
  return (
    <>
      {obstacle ? (
        <Alert variant="warning" data-testid="old-operations-blocked">
          <AlertDescription>{obstacle}</AlertDescription>
        </Alert>
      ) : null}
      <p data-testid="old-operations-numbers">{countText(numbers)}</p>
      <p data-testid="old-operations-clock">{clockText(numbers)}</p>
      {canRemove(numbers) ? <Removal numbers={numbers} /> : null}
      <Standing numbers={numbers} />
    </>
  );
}

/** Why the last choice was not taken. The keyboard goes there: the button that had it is off by then. */
function Refusal({ problem, hasNumbers }: { problem: string; hasNumbers: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), [problem]);
  return (
    <Alert ref={box} tabIndex={-1} variant="destructive" role="alert" data-testid="old-operations-refused">
      <AlertDescription>
        {problem}
        {hasNumbers ? ' These are the numbers now.' : ''}
      </AlertDescription>
    </Alert>
  );
}

function Progress({ children }: { children: ReactNode }) {
  return (
    <span className="text-muted-foreground flex items-center gap-2">
      <Spinner /> <span>{children}</span>
    </span>
  );
}

interface StatusProps {
  dialog: DialogState;
  sent: SentChoice | null;
  /** What the server says of a decision that runs; null: none does. */
  running: string | null;
}

function StatusText({ dialog: { numbers, problem }, sent, running }: StatusProps) {
  if (sent !== null || running !== null) {
    const isLost = sent?.isAnswerLost === true && running === null;
    const lost = 'The answer of the server did not come. Asking it what became of the choice…';
    return (
      <Progress>
        {isLost ? lost : (running ?? 'The choice is on its way…')} You can close this dialog: the server goes on, and
        closing takes nothing back.
      </Progress>
    );
  }
  if (numbers !== null) return <span className="sr-only">The numbers are here. {countText(numbers)}</span>;
  return problem === null ? <Progress>Reading the operations…</Progress> : null;
}

const removeLabel = (numbers: DetailsNumbers | null): string =>
  numbers !== null && removableTotal(numbers).operations === 0
    ? 'Remove by itself from now on'
    : 'Remove them, and from now on by itself';

export interface OldOperationsDialogProps extends StatusProps {
  onChoose: (choice: DetailsChoice) => void;
  onClose: () => void;
}

export function OldOperationsDialog({ dialog, sent, running, onChoose, onClose }: OldOperationsDialogProps) {
  const { numbers, problem } = dialog;
  const canChoose = numbers !== null && numbers.isOwnDatabase && sent === null && running === null;
  return (
    <Modal
      title="Details of old operations"
      onClose={onClose}
      testId="old-operations-dialog"
      footer={
        <>
          <Button type="button" variant="outline" disabled={!canChoose} onClick={() => onChoose('keep')}>
            {sent?.choice === 'keep' ? <Spinner /> : null}
            Keep everything
          </Button>
          <Button
            type="button"
            variant="destructive"
            // Its words do not fit in one line of a narrow phone.
            className="h-auto min-h-9 whitespace-normal"
            disabled={!canChoose || !canRemove(numbers)}
            onClick={() => onChoose('remove')}
          >
            {sent?.choice === 'remove' ? <Spinner /> : null}
            {removeLabel(numbers)}
          </Button>
        </>
      }
    >
      <div className="grid min-w-0 gap-3 wrap-anywhere">
        <WhatGoes />
        {problem ? <Refusal problem={problem} hasNumbers={numbers !== null} /> : null}
        {numbers ? <Numbers numbers={numbers} /> : null}
        <div role="status" data-testid="old-operations-status">
          <StatusText dialog={dialog} sent={sent} running={running} />
        </div>
      </div>
    </Modal>
  );
}
