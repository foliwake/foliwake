// «Danger zone» of the Storage screen: the owner's reset of the site's storage (core sites.resetStorage).
// It reads the plan first (what is lost, what is done),
// then asks for the site id typed again; core refuses anything else. The reset runs in the admin server;
// this follows its operation until it ends. It publishes nothing.
import { useEffect, useMemo, useState } from 'react';

import { CoreClient, type CoreOperation, type ResetStoragePlan } from '../api/core';
import type { SiteView } from '../api/types';
import { useApp } from '../app-context';
import { isActive } from '../operation-state';

import { CoreOperationRow } from '@/components/core-operation-row';
import { ICON } from '@/components/icons';
import { Modal } from '@/components/modal';
import { Note } from '@/components/note';
import { buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { codeClass, panelClass } from '@/lib/classes';

const POLL_MS = 2000;

const head = (value: ResetStoragePlan['live']): string => (value ? `${value.siteRelease}${value.generation === null ? '' : ` (generation ${value.generation})`}` : 'none');
const size = (bytes: number): string => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`);

function PlanView({ plan }: { plan: ResetStoragePlan }) {
  return (
    <div className="grid gap-2" data-testid="reset-storage-plan">
      <Note title="Live will be EMPTY (no pages) until you publish again." warning>
        The reset makes version 1 with code only; visitors see no pages until you preview and publish.
      </Note>
      {plan.storage?.kind !== 'local' ? <p>The site’s storage key (R2/S3) needs permission to delete objects; without it the reset stops at the storage step.</p> : null}
      <Note title="Lost: live, preview and the bucket's contents." warning>
        <ul className="list-disc pl-5">
          <li>Live: {head(plan.live)}</li>
          <li>Preview: {head(plan.preview)}</li>
          <li>
            Storage:{' '}
            {plan.storage
              ? `${plan.storage.truncated ? 'at least ' : ''}${plan.storage.objects} object(s), ${size(plan.storage.bytes)} — deleted`
              : `could not be counted (${plan.storageProblem?.message ?? 'unknown'})`}
          </li>
          <li>
            {plan.history
              ? `Release history (${plan.history.committedReleases} committed release(s)) and page journal (${plan.history.pageJournal} page(s)) — archived in the state folder, not deleted`
              : 'No state database yet'}
          </li>
        </ul>
      </Note>
      <p>
        Then, in order: <code className={codeClass}>{plan.steps.join(' → ')}</code>. Code prepared again: <code className={codeClass}>{plan.code.rev ?? 'HEAD'}</code> (version 1, no
        pages). Sources synced again: {plan.sources.length ? plan.sources.join(', ') : 'none'}. Nothing is previewed or published.
      </p>
      {plan.unfinishedOperations > 0 ? <Note title={`${plan.unfinishedOperations} operation(s) of this site still run.`} warning>The reset is refused until they end.</Note> : null}
      {plan.resume ? (
        <Note title="An earlier reset stopped.">
          It finished {plan.resume.done.join(', ') || 'no step'}; this one goes on from there.
        </Note>
      ) : null}
      <p className="text-muted-foreground">Restart the origin and integration services afterwards: a process that keeps the old state open writes into the archive.</p>
    </div>
  );
}

export function ResetStorageSection({ site }: { site: SiteView }) {
  const { api } = useApp();
  const core = useMemo(() => new CoreClient(api), [api]);
  const [plan, setPlan] = useState<ResetStoragePlan | null>(null);
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [operation, setOperation] = useState<CoreOperation | null>(null);

  // Follows the accepted reset until it ends.
  useEffect(() => {
    if (!operation || !isActive(operation)) return undefined;
    const timer = window.setInterval(() => {
      core.operation(site.id, operation.id).then(setOperation, (e: unknown) => setError(e instanceof Error ? e.message : 'The reset could not be read.'));
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [core, operation, site.id]);

  const reread = (id: string) => core.operation(site.id, id).then(setOperation, () => undefined);

  const showPlan = async () => {
    setError(null);
    setBusy(true);
    try {
      setPlan(await core.resetStoragePlan(site.id));
      setTyped('');
      setOpen(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The plan could not be read.');
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    setBusy(true);
    setError(null);
    try {
      setOperation(await core.resetStorage(site.id, typed));
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The reset was refused.');
    } finally {
      setBusy(false);
    }
  };

  const running = operation !== null && isActive(operation);
  return (
    <section className={`${panelClass} border-destructive/50`} aria-label="Danger zone" data-testid="reset-storage">
      <h2 className="flex items-center gap-2">
        <ICON.danger className="text-destructive size-5 shrink-0" aria-hidden="true" />
        Danger zone
      </h2>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3>Reset storage</h3>
          <p>
            Recreates this site’s storage in one step: archives its state, <strong>deletes every object in its bucket</strong>, binds bucket and state again,
            prepares its code and syncs its sources. Publishes nothing. Only the installation’s owner can do this.
          </p>
        </div>
        <button type="button" className={buttonVariants({ variant: 'destructive' })} disabled={busy || running} onClick={() => void showPlan()}>
          Reset storage…
        </button>
      </div>
      {error ? (
        <Note title="Reset storage" warning>
          {error}
        </Note>
      ) : null}
      {operation ? (
        <CoreOperationRow
          operation={operation}
          testId="reset-storage-operation"
          onSettled={() => void reread(operation.id)}
        />
      ) : null}
      {open && plan ? (
        <Modal
          title={`Reset storage of ${site.id}`}
          onClose={() => setOpen(false)}
          wide
          testId="reset-storage-dialog"
          initialFocus="#reset-storage-confirm"
          footer={
            <>
              <button type="button" className={buttonVariants({ variant: 'outline' })} onClick={() => setOpen(false)}>
                Cancel
              </button>
              <button type="button" className={buttonVariants({ variant: 'destructive' })} disabled={busy || typed !== plan.confirm || plan.unfinishedOperations > 0} onClick={() => void reset()}>
                Delete storage and reset
              </button>
            </>
          }
        >
          <PlanView plan={plan} />
          <label className="grid gap-1" htmlFor="reset-storage-confirm">
            <span>
              Type the site id <code className={codeClass}>{plan.confirm}</code> to confirm
            </span>
            <Input id="reset-storage-confirm" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
          </label>
        </Modal>
      ) : null}
    </section>
  );
}
