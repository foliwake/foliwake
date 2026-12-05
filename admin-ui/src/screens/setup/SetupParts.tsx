// The frame of the setup page: header actions, banners and the discard dialog.
import type { DraftView } from '../../api/types';

import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export function SetupHeader({
  title,
  draft,
  busy,
  operationRunning,
  setConfirmDiscard,
  onLeave,
  saveLater,
}: {
  title: string;
  draft: DraftView | null;
  busy: string | null;
  operationRunning: boolean;
  setConfirmDiscard: (open: boolean) => void;
  onLeave: () => void;
  saveLater: () => Promise<void>;
}) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-4 [&_h1]:mb-2 [&_h1]:text-3xl">
      <div>
        <h1>{title}</h1>
      </div>
      <div className="flex flex-wrap gap-2.5">
        {draft ? (
          <button
            type="button"
            className={buttonVariants({ variant: 'outline' })}
            onClick={() => setConfirmDiscard(true)}
            disabled={busy !== null || operationRunning}
          >
            {draft.finalized ? 'Close setup' : 'Discard setup'}
          </button>
        ) : (
          <button
            type="button"
            className={buttonVariants({ variant: 'outline' })}
            onClick={onLeave}
            disabled={busy !== null}
          >
            Cancel setup
          </button>
        )}
        <button
          type="button"
          className={buttonVariants({ variant: 'outline' })}
          onClick={() => void saveLater()}
          disabled={busy !== null}
        >
          Save and finish later
        </button>
      </div>
    </header>
  );
}

/** A save conflict or error (with «Load the saved version»), and an interrupted check. */
export function SetupBanners({
  draft,
  banner,
  reloadSaved,
}: {
  draft: DraftView | null;
  banner: { kind: 'conflict' | 'error' | 'info'; message: string } | null;
  reloadSaved: () => Promise<void>;
}) {
  return (
    <>
      {banner ? (
        <div
          className={cn(
            'bg-card flex flex-wrap items-center justify-between gap-3.5 rounded-md border border-l-4 px-4 py-3',
            banner.kind === 'info' ? 'border-l-primary' : 'border-l-warning bg-warning-surface',
          )}
          role={banner.kind === 'info' ? 'status' : 'alert'}
          data-testid="setup-banner"
        >
          <p>{banner.message}</p>
          {banner.kind === 'conflict' ? (
            <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={() => void reloadSaved()}>
              Load the saved version
            </button>
          ) : null}
        </div>
      ) : null}
      {draft?.lastOperation?.outcome === 'interrupted' && draft.lastOperation.kind.startsWith('check:') ? (
        <Note title="A check was interrupted." warning>
          {draft.lastOperation.message}
        </Note>
      ) : null}
    </>
  );
}

export function DiscardDialog({
  draft,
  setConfirmDiscard,
  discard,
}: {
  draft: DraftView | null;
  setConfirmDiscard: (open: boolean) => void;
  discard: () => Promise<void>;
}) {
  return (
    <Modal
      title={draft?.finalized ? 'Close this setup?' : 'Discard this setup?'}
      onClose={() => setConfirmDiscard(false)}
      testId="setup-discard-dialog"
      footer={
        <>
          <Button type="button" variant="outline" onClick={() => setConfirmDiscard(false)}>
            Keep it
          </Button>
          <Button type="button" variant={draft?.finalized ? 'default' : 'destructive'} onClick={() => void discard()}>
            {draft?.finalized ? 'Close setup' : 'Discard setup'}
          </Button>
        </>
      }
    >
      <p>
        {draft?.finalized
          ? `The website ${draft.finalized.siteId} stays configured; only this setup page is closed.`
          : 'The unfinished setup is moved aside on the server (not deleted). Nothing was added to the configuration.'}
      </p>
    </Modal>
  );
}
