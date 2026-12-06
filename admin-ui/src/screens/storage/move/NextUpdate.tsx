// After a passing check: what this version can and cannot do. The copy, the check of every file and the
// switch are not built yet, so this says so plainly, says that nothing changed, and offers no button that
// would pretend to move.
import type { StorageSummary } from '../../../api/storage-types';
import { STORAGE_DOCS_URL } from '../move-texts';
import { KIND_NAME, KIND_TITLE } from '../storage-kind';
import type { MoveDraft } from './move-draft';

import { ICON } from '@/components/icons';
import { buttonVariants } from '@/components/ui/button';
import { codeClass, linkClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

function Where({ draft }: { draft: MoveDraft }) {
  if (draft.kind === 'local' || !draft.kind) return <>this server’s disk</>;
  return (
    <>
      {KIND_TITLE[draft.kind]}, bucket <code className={codeClass}>{draft.bucket.trim()}</code>
    </>
  );
}

export function NextUpdate({ summary, draft }: { summary: StorageSummary; draft: MoveDraft }) {
  return (
    <section className="grid gap-3 text-sm" aria-labelledby="move-next-title" data-testid="move-next-update">
      <h3 id="move-next-title" tabIndex={-1} className="text-base outline-none">
        The move itself arrives in the next update
      </h3>
      <p>
        The connection to <Where draft={draft} /> works. This version of Foliwake can check new storage, but it cannot
        copy {summary.site}’s releases there yet.
      </p>
      <p>
        <strong>Nothing was changed.</strong> {summary.site} still uses {KIND_NAME[summary.kind]}, and the check left
        nothing behind.
      </p>
      {draft.kind === 'local' ? null : (
        <p className="text-muted-foreground">
          Keep the bucket and the two key variables as they are: when moving arrives, you pick them here again.
        </p>
      )}
      <p>
        <a className={linkClass} href={STORAGE_DOCS_URL} target="_blank" rel="noreferrer">
          Read about a site’s storage
          <ICON.external className="ml-1 inline size-3.5 align-[-0.125em]" aria-hidden="true" />
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      </p>
    </section>
  );
}

export function NextUpdateFooter({ onBack, onClose }: { onBack: () => void; onClose: () => void }) {
  return (
    <>
      <button type="button" className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')} onClick={onBack}>
        Back
      </button>
      <span className="flex-1" />
      <button type="button" className={cn(buttonVariants(), 'max-sm:h-11')} onClick={onClose}>
        Close
      </button>
    </>
  );
}
