// "Remove old copy…": what is deleted (every file of the old copy, where it is), that it cannot be undone and
// that moving back is then gone, why core would refuse it now, and the site ID typed again. The button stays
// focusable with its reason next to it until it may be sent; a refused removal says core's fixed text.
import { useEffect } from 'react';

import type { RemovePreviousStoragePlan } from '../../../api/storage-old-copy-types';
import { fileCount, formatBytes } from '../summary-texts';
import { TypedSiteId } from '../TypedSiteId';
import { doneWhen } from './run-texts';
import { oldCopyKeysMissing, oldCopyPlace, removeWhyNot } from './old-copy-texts';
import type { OldCopyRemoval } from './use-old-copy';

import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { Spinner } from '@/components/spinner';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

type Dialog = OldCopyRemoval['dialog'];

function Refusal({ code, title, message }: { code: string; title: string; message: string }) {
  return (
    <div
      className="bg-danger-surface rounded-md px-3.5 py-3 text-sm"
      role="alert"
      data-testid="remove-old-copy-refused"
      data-code={code}
    >
      <strong>{title}</strong> {message}
    </div>
  );
}

function PlanBody({ plan, current }: { plan: RemovePreviousStoragePlan; current: string }) {
  const amount = `${fileCount(plan.objects)}, ${formatBytes(plan.bytes)}`;
  return (
    <>
      <Note title="Every file of the old copy is deleted." warning>
        <span data-testid="remove-old-copy-what">
          {amount} on {oldCopyPlace(plan.previous)}, as it was {doneWhen(plan.asOf)}.
        </span>{' '}
        This can’t be undone: {plan.site} can no longer move back to it.
      </Note>
      <p>
        {plan.site} keeps using {current}; its files are not touched.
      </p>
      {oldCopyKeysMissing(plan) ? (
        <p className="text-muted-foreground">A key variable of the old copy is not set on this server.</p>
      ) : null}
      {plan.problem ? (
        <Refusal code={plan.problem.code} title="The old copy can’t be removed now." message={plan.problem.message} />
      ) : null}
    </>
  );
}

function Footer({ dialog, onRemove }: { dialog: Dialog; onRemove: () => void }) {
  const why = removeWhyNot(dialog.plan, dialog.typed);
  const busy = dialog.start.state === 'starting';
  return (
    <>
      {why === null ? null : (
        <p className="text-muted-foreground self-center text-sm" id="remove-old-copy-why" data-testid="remove-why-not">
          {why}
        </p>
      )}
      <button
        type="button"
        className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')}
        onClick={dialog.close}
      >
        Cancel
      </button>
      <button
        type="button"
        className={cn(buttonVariants({ variant: 'destructive' }), 'max-sm:h-11', why !== null && 'opacity-50')}
        aria-disabled={why === null && !busy ? undefined : true}
        aria-describedby={why === null ? undefined : 'remove-old-copy-why'}
        onClick={onRemove}
        data-testid="remove-old-copy-go"
      >
        {busy ? <Spinner className="size-4" /> : null}
        Delete the old copy
      </button>
    </>
  );
}

interface RemoveOldCopyProps {
  dialog: Dialog;
  /** The storage the site uses now, in running text. */
  current: string;
  onRemove: () => void;
}

/** The typed ID takes focus once the plan shows (the dialog opens while it is read). */
function useTypedFocus(ready: boolean) {
  useEffect(() => {
    if (ready) document.getElementById('remove-old-copy-typed')?.focus();
  }, [ready]);
}

export function RemoveOldCopy({ dialog, current, onRemove }: RemoveOldCopyProps) {
  const read = dialog.plan;
  useTypedFocus(read.state === 'ready');
  return (
    <Modal
      title="Remove the old copy"
      onClose={dialog.close}
      footer={<Footer dialog={dialog} onRemove={onRemove} />}
      testId="remove-old-copy-dialog"
    >
      {read.state === 'loading' ? (
        <p className="text-muted-foreground flex items-center gap-2" data-testid="remove-old-copy-loading">
          <Spinner className="size-4" />
          Reading the old copy…
        </p>
      ) : null}
      {read.state === 'failed' ? (
        <Refusal code="READ_FAILED" title="The old copy could not be read." message={read.message} />
      ) : null}
      {read.state === 'ready' ? <PlanBody plan={read.plan} current={current} /> : null}
      {read.state === 'ready' ? (
        <TypedSiteId
          id="remove-old-copy-typed"
          site={read.plan.confirm}
          typed={dialog.typed}
          onTyped={dialog.setTyped}
        />
      ) : null}
      {dialog.start.state === 'refused' ? (
        <Refusal code={dialog.start.code} title="Nothing was deleted." message={dialog.start.message} />
      ) : null}
    </Modal>
  );
}
