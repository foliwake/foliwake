// Asked before a recovery that may change live: which writes were on their way, and that they may arrive now.
// Exactly these are sent with the yes; when another one stopped meanwhile, it is asked again with the new list.
import type { LiveWrite } from './run';

import { Modal } from '@/components/modal';
import { Button } from '@/components/ui/button';

/** What is confirmed can be read whole, also when the line names only the first pages. */
function AllPages({ pages }: { pages: string[] }) {
  return (
    <details className="text-sm" data-testid="recover-all-pages">
      <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer">
        Show all {pages.length} pages
      </summary>
      <p>{pages.join(', ')}</p>
    </details>
  );
}

export function RecoveryConfirm({
  writes,
  isAgain,
  onConfirm,
  onCancel,
}: {
  writes: LiveWrite[];
  /** The list changed after a yes: nothing was done yet. */
  isAgain: boolean;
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
      {isAgain ? (
        <p role="status" data-testid="recover-again">
          <strong>Something else stopped meanwhile, so nothing was done yet.</strong> This is the list now.
        </p>
      ) : null}
      <p>This stopped on its way to live, and whether it arrived is not known:</p>
      <ul className="list-disc pl-5 wrap-anywhere" data-testid="recover-goes-live">
        {writes.map((write) => (
          <li key={write.id}>
            {write.text}
            {write.pages ? <AllPages pages={write.pages} /> : null}
          </li>
        ))}
      </ul>
      <p>
        Finishing looks first. What did not arrive <strong>may go live now</strong>, as it was confirmed then.
      </p>
      <p className="text-muted-foreground">
        Everything else of this website that stopped halfway is closed too. Nothing is started again.
      </p>
    </Modal>
  );
}
