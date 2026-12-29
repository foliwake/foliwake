// Asked before a recovery that may change live: which commits were on their way, and that they may arrive now.
import type { GoesLive } from './run';
import { goesLiveText } from './words';

import { Modal } from '@/components/modal';
import { Button } from '@/components/ui/button';

function Commits({ goesLive }: { goesLive: GoesLive }) {
  if (goesLive.unread !== null) {
    return (
      <p>
        What stopped could not be read ({goesLive.unread}). A change to live that stopped on its way{' '}
        <strong>may go live now</strong>.
      </p>
    );
  }
  return (
    <>
      <p>This stopped on its way to live, and whether it arrived is not known:</p>
      <ul className="list-disc pl-5 wrap-anywhere" data-testid="recover-goes-live">
        {goesLive.commits.map((commit) => (
          <li key={commit.operation_id}>{goesLiveText(commit)}</li>
        ))}
      </ul>
      <p>
        Finishing looks first. If it did not arrive, <strong>it may go live now</strong>, as it was confirmed then.
      </p>
    </>
  );
}

export function RecoveryConfirm({
  goesLive,
  onConfirm,
  onCancel,
}: {
  goesLive: GoesLive;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      title="Finish it and change live?"
      onClose={onCancel}
      initialFocus="[data-cancel]"
      testId="recover-confirm"
      footer={
        <>
          <Button type="button" variant="outline" data-cancel onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" data-testid="recover-confirm-button" onClick={onConfirm}>
            Finish it; it may go live
          </Button>
        </>
      }
    >
      <Commits goesLive={goesLive} />
      <p className="text-muted-foreground">
        Everything else of this website that stopped halfway is closed too. Nothing is started again.
      </p>
    </Modal>
  );
}
