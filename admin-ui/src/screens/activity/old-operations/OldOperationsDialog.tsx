// Asks the owner of the installation about the long lists of old operations: the numbers, what a yes means, and two
// choices. Both approve something, so both stand in the dialog, and closing it decides nothing.
import type { DetailsNumbers } from '../../../api/operation-details';
import { type DecisionState, useDecision } from './use-decision';
import { amountText, byText, daysText, kindsText, removableTotal } from './words';

import { CommandLine } from '@/components/command-line';
import { Modal } from '@/components/modal';
import { Spinner } from '@/components/spinner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { formatTime } from '@/lib/format';

function Going({ numbers }: { numbers: DetailsNumbers }) {
  const { keepDays, cutOff, scannedAt } = numbers.report;
  const total = removableTotal(numbers);
  if (total.operations === 0) return <p>Nothing is older than {daysText(keepDays.value)} now.</p>;
  return (
    <>
      <p data-testid="old-operations-numbers">
        The long lists of <strong>{amountText(total)}</strong> can go: {kindsText(numbers)}. They ended before{' '}
        {formatTime(cutOff)}, more than {daysText(keepDays.value)} ago by the server’s clock, which says{' '}
        {formatTime(scannedAt)}.
      </p>
      <p>
        <strong>This cannot be undone.</strong> Make a backup first. For a server in Docker:
      </p>
      <CommandLine command="foliwake docker backup" />
    </>
  );
}

function Meaning({ numbers }: { numbers: DetailsNumbers }) {
  const { keepDays, approval } = numbers.report;
  const days = daysText(keepDays.value);
  return (
    <>
      <p>
        If you say yes, the server also goes on by itself from now on. It removes such lists when they are as old as the
        setting of this website says then ({days} now), and never when they are younger than {days}.
      </p>
      {approval ? (
        <p data-testid="old-operations-standing">
          What holds now: {daysText(approval.keepDays)}, {byText(approval.by)} on {formatTime(approval.at)}. Your choice
          replaces it.
        </p>
      ) : null}
    </>
  );
}

function Blocked({ numbers }: { numbers: DetailsNumbers }) {
  const [blocker] = numbers.report.blocked?.first ?? [];
  if (!blocker) return null;
  const { operation, detail } = blocker;
  return (
    <Alert variant="warning" data-testid="old-operations-blocked">
      <AlertDescription>
        Nothing can be removed now: {operation === null ? detail : `operation ${operation}: ${detail}`}.
      </AlertDescription>
    </Alert>
  );
}

function Body({ numbers, problem }: Pick<DecisionState, 'numbers' | 'problem'>) {
  return (
    <div className="grid min-w-0 gap-3 wrap-anywhere">
      <p>
        A sync keeps a list of all its items; a preview and a publication keep the details of the pages they prepared.
        Later they are not needed. The operations stay in Activity with their times and results, and so do versions,
        undo and rollback.
      </p>
      {problem ? (
        <Alert variant="destructive" role="alert" data-testid="old-operations-refused">
          <AlertDescription>
            {problem}
            {numbers ? ' These are the numbers now.' : ''}
          </AlertDescription>
        </Alert>
      ) : null}
      {numbers ? (
        <>
          <Blocked numbers={numbers} />
          <Going numbers={numbers} />
          <Meaning numbers={numbers} />
        </>
      ) : null}
      {!numbers && !problem ? (
        <p className="text-muted-foreground flex items-center gap-2" role="status">
          <Spinner /> Reading the operations…
        </p>
      ) : null}
    </div>
  );
}

const removeLabel = (numbers: DetailsNumbers | null): string =>
  numbers !== null && removableTotal(numbers).operations === 0
    ? 'Remove by itself from now on'
    : 'Remove them, and from now on by itself';

export function OldOperationsDialog({ siteId, onClose }: { siteId: string; onClose: () => void }) {
  const { numbers, sending, problem, choose } = useDecision(siteId, onClose);
  const cannotChoose = numbers === null || sending !== null;
  const cannotRemove = cannotChoose || numbers.report.blocked !== null || numbers.report.cutOff === null;
  return (
    <Modal
      title="Details of old operations"
      onClose={onClose}
      testId="old-operations-dialog"
      footer={
        <>
          <Button type="button" variant="outline" disabled={cannotChoose} onClick={() => void choose('keep')}>
            {sending === 'keep' ? <Spinner /> : null}
            Keep everything
          </Button>
          <Button
            type="button"
            variant="destructive"
            // Its words do not fit in one line of a narrow phone.
            className="h-auto min-h-9 whitespace-normal"
            disabled={cannotRemove}
            onClick={() => void choose('remove')}
          >
            {sending === 'remove' ? <Spinner /> : null}
            {removeLabel(numbers)}
          </Button>
        </>
      }
    >
      <Body numbers={numbers} problem={problem} />
    </Modal>
  );
}
