// Save feedback shared by every form: conflict guidance, validation summary,
// the saved notice with next steps and restart requirements, and the save row.
import { CircleAlert, CircleCheck, RefreshCw } from 'lucide-react';
import type { ReactNode } from 'react';

import { useApp, type CheckRun, type SaveOutcome, type SavedNotice } from '../app-context';
import type { CheckResult, StorageWriteResult } from '../api/types';

import { ErrorSummary } from '@/components/fields';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { codeBlockClass, codeClass, monoClass, textButtonClass } from '@/lib/classes';
import { formatTime, shortRevision } from '@/lib/format';
import { cn } from '@/lib/utils';

function ChangedBanner({
  testId,
  title,
  children,
  action,
  onAction,
}: {
  testId: string;
  title: string;
  children: ReactNode;
  action: string;
  onAction: () => void;
}) {
  return (
    <Alert variant="warning" role="alert" data-testid={testId}>
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <p>{children}</p>
        <Button type="button" variant="outline" size="sm" className="mt-1" onClick={onAction}>
          <RefreshCw aria-hidden="true" />
          {action}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

/** Follow-up 2: the configuration changed outside this form; the unsaved draft is kept until the user re-reads. */
export function ExternalChangeNotice({ onReread }: { onReread: () => void }) {
  return (
    <ChangedBanner testId="external-change" title="The configuration changed outside this form." action="Re-read settings" onAction={onReread}>
      Another tab, an editor or another form saved a newer version of the file. Your unsaved values are still in this form; saving them as they are is refused
      as a conflict. Re-read the settings to start again from the file (your unsaved values are discarded).
    </ChangedBanner>
  );
}

export function ConflictBanner({ onReload }: { onReload: () => void }) {
  return (
    <ChangedBanner testId="conflict" title="The configuration file changed after you loaded it." action="Reload configuration" onAction={onReload}>
      Another browser tab or an editor saved a newer version. Nothing was saved. Your edits are still in this form — note anything you need, then reload the
      current configuration and apply your change again.
    </ChangedBanner>
  );
}

/** Banner after a successful save: what changed, next CLI steps and restart requirements. */
export function SavedBanner({ notice, onDismiss }: { notice: SavedNotice; onDismiss: () => void }) {
  const { response } = notice;
  return (
    <Alert variant="info" className="mb-4" role="status" data-testid="saved-notice" data-unchanged={notice.unchanged || undefined}>
      <CircleCheck aria-hidden="true" />
      <AlertTitle className="flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold">{notice.unchanged ? `${notice.what}: no changes to save` : `${notice.what} saved`}</h2>
        <button type="button" className={textButtonClass} onClick={onDismiss}>
          Dismiss
        </button>
      </AlertTitle>
      <AlertDescription>
        {notice.unchanged ? (
          <p className="text-muted-foreground">
            The configuration file already has these values; nothing was written (revision <code className={codeClass}>{shortRevision(response.revision)}</code>
            ).
          </p>
        ) : (
          <p className="text-muted-foreground">
            Configuration file revision <code className={codeClass}>{shortRevision(response.revision)}</code>. Saving changed configuration only: nothing was
            checked, synced, promoted, previewed, published or restarted.
          </p>
        )}
        {response.affectedSites && response.affectedSites.length > 0 ? (
          <p>
            Affects every site using these shared settings: <strong>{response.affectedSites.join(', ')}</strong>.
          </p>
        ) : null}
        {response.restart.length > 0 ? (
          <>
            <h3 className="mt-2 font-semibold">Required before it takes effect</h3>
            <ul className="grid gap-1" data-testid="restart-requirements">
              {response.restart.map((item) => (
                <li key={`${item.action}-${item.reason}`}>
                  <strong>{item.action}</strong> — {item.reason}
                  {item.command ? <code className={codeBlockClass}>{item.command}</code> : null}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="text-muted-foreground">No restart is required.</p>
        )}
        {response.nextSteps.length > 0 ? (
          <>
            <h3 className="mt-2 font-semibold">Next steps</h3>
            <ol className="grid list-decimal gap-1 pl-5" data-testid="next-steps">
              {response.nextSteps.map((step) => (
                <li key={step}>
                  <code className={codeBlockClass}>{step}</code>
                </li>
              ))}
            </ol>
          </>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

export function SiteSavedNotice({ siteId }: { siteId: string }) {
  const { saved, dismissSaved } = useApp();
  const notice = saved[siteId];
  if (!notice) return null;
  return <SavedBanner notice={notice} onDismiss={() => dismissSaved(siteId)} />;
}

function invalidTitle(code: string | undefined): string {
  if (code === 'FIELD_BOUND') return 'Not saved: a bound field cannot change for an existing site.';
  if (code === 'SOURCE_PLUGIN_UNAVAILABLE') return 'Not saved: a source uses a plugin that is not installed and compatible.';
  return 'Not saved. Fix these problems:';
}

/** Save row + outcome (conflict / problems / error). */
export function SaveRow({
  outcome,
  busy,
  onReload,
  otherProblems,
  label = 'Save changes',
  scope = 'Updates this site’s configuration only.',
  disabled = false,
  compact = false,
  aside,
}: {
  outcome: SaveOutcome | null;
  busy: boolean;
  onReload: () => void;
  otherProblems: string[];
  label?: string;
  scope?: ReactNode;
  disabled?: boolean;
  /** Only the button and `aside` (the redesigned Settings and Code forms): no scope line, no save note. */
  compact?: boolean;
  /** Feedback next to the button (a saved confirmation, a count of fields to fix). */
  aside?: ReactNode;
}) {
  return (
    <div className="grid gap-3">
      {outcome?.kind === 'conflict' ? <ConflictBanner onReload={onReload} /> : null}
      {outcome?.kind === 'error' ? (
        <Alert variant="destructive" role="alert">
          <CircleAlert aria-hidden="true" />
          <AlertDescription>
            <p>
              <strong>Not saved.</strong> {outcome.message}
            </p>
          </AlertDescription>
        </Alert>
      ) : null}
      {outcome?.kind === 'invalid' ? (
        <ErrorSummary
          title={invalidTitle(outcome.code)}
          problems={otherProblems.length > 0 ? otherProblems : Object.keys(outcome.fields).length > 0 ? ['See the highlighted fields.'] : outcome.problems}
        />
      ) : null}
      {compact ? (
        <div className="flex flex-wrap items-center gap-3 border-t pt-4">
          <Button type="submit" disabled={busy || disabled} aria-busy={busy || undefined}>
            {busy ? 'Saving…' : label}
          </Button>
          {aside}
        </div>
      ) : (
      <div className="flex flex-wrap items-end justify-between gap-3 border-t pt-4">
        <span className="grid max-w-2xl gap-1 text-sm">
          {scope}
          <small className="text-muted-foreground text-xs" data-testid="save-note">
            Saving writes the configuration file only: no code promotion, no change of page owners, no publication. The file is written as JSON with 2-space
            indentation, so the first save may re-indent a hand-formatted file (values and key order stay the same).
          </small>
        </span>
        <Button type="submit" disabled={busy || disabled} aria-busy={busy || undefined}>
          {busy ? 'Saving…' : label}
        </Button>
      </div>
      )}
    </div>
  );
}

function isWrite(result: CheckResult | StorageWriteResult): result is StorageWriteResult {
  return 'cleanup' in result;
}

const checkBox = 'grid gap-1.5 rounded-lg border p-3 text-sm';

/** Result of an explicit check, labelled with the configuration revision it tested; stale after a change. */
export function CheckResultView({ run, currentRevision, testId }: { run: CheckRun | undefined; currentRevision: string | null; testId?: string }) {
  if (!run) return null;
  if (run.state === 'running') {
    return (
      <div className={cn(checkBox, 'text-muted-foreground')} role="status" data-testid={testId}>
        Checking…
      </div>
    );
  }
  if (run.state === 'failed') {
    return (
      <div className={cn(checkBox, 'bg-danger-surface border-transparent')} role="status" data-testid={testId}>
        <p>
          Check could not run: {run.message} <span className={monoClass}>({run.code})</span>
        </p>
      </div>
    );
  }
  const { result } = run;
  const stale = currentRevision !== null && result.revision !== currentRevision;
  return (
    <div
      className={cn(checkBox, !result.ok && 'bg-danger-surface border-transparent', stale && 'opacity-70')}
      role="status"
      data-testid={testId}
      data-stale={stale || undefined}
    >
      <div className="flex flex-wrap items-center gap-2">
        <strong>{result.ok ? 'Passed' : result.code === 'SOURCE_UNSUPPORTED' ? 'Not supported on this server' : 'Failed'}</strong>
        {stale ? <Badge variant="warning">Stale — configuration changed since this check</Badge> : null}
      </div>
      <p>{result.message}</p>
      {result.items && result.items.length > 0 ? (
        <ul className="grid gap-0.5">
          {result.items.map((item, index) => (
            <li key={`${item.name}-${index}`} className={item.ok ? 'text-success' : 'text-destructive'} data-ok={item.ok}>
              <span aria-hidden="true">{item.ok ? '✓' : '✕'}</span> <strong>{item.name}</strong> <span className="text-foreground">{item.message}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {isWrite(result) ? (
        <p>
          Cleanup: <strong>{result.cleanup}</strong>
          {result.prefix ? (
            <>
              {' '}
              under <code className={codeClass}>{result.prefix}</code>
            </>
          ) : null}
          {result.leftoverKeys && result.leftoverKeys.length > 0 ? (
            <>
              . Remaining test objects: <code className={codeClass}>{result.leftoverKeys.join(', ')}</code>
            </>
          ) : null}
        </p>
      ) : null}
      <small className="text-muted-foreground text-xs">
        {result.target ? (
          <>
            Tested <span className={monoClass}>{result.target}</span> ·{' '}
          </>
        ) : null}
        configuration revision <span className={monoClass}>{shortRevision(result.revision)}</span> · {formatTime(result.checkedAt)}
      </small>
    </div>
  );
}
