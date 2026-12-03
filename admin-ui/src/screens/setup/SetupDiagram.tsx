// "How this site works", built up during setup from REAL states only:
// configured (the draft holds the settings), checked (a stored check that
// still matches them), prepared (storage initialized, a preview the engine
// reports). Content on the left and the frontend on the right converge into
// the preview, then review/publish, then live. Delivery sits under details.
import { useApp } from '../../app-context';
import { isInstalled, type DraftStage, type DraftView, type Job, type PluginEntry, type ReleaseView } from '../../api/types';
import { defaultValue, pruneEmpty } from '../../forms/schema';
import { SOURCE_ID, type SetupForm } from './model';
import { currentCheck } from './stages';

import { disclosureClass, monoClass } from '@/lib/classes';
import { formatTime } from '@/lib/format';
import { cn } from '@/lib/utils';

type NodeState = 'empty' | 'configured' | 'checked' | 'failed' | 'running' | 'done';

const nodeClass = 'bg-card grid min-w-0 gap-0.5 rounded-lg border px-3.5 py-3 text-left wrap-anywhere [&_span]:text-muted-foreground [&_span]:text-xs';

/** How a box of the setup diagram looks in each state (empty: dashed; done or checked: highlighted). */
const NODE_STATE: Record<NodeState, string> = {
  empty: 'border-dashed',
  configured: '',
  checked: 'border-primary bg-accent',
  done: 'border-primary bg-accent',
  running: 'border-primary',
  failed: 'border-warning bg-warning-surface',
};

function Node({ title, detail, state, onClick, testId }: { title: string; detail: string; state: NodeState; onClick?: () => void; testId: string }) {
  const body = (
    <>
      <strong>{title}</strong>
      <span>{detail}</span>
    </>
  );
  return onClick ? (
    <button
      type="button"
      className={cn(nodeClass, 'hover:border-primary cursor-pointer', NODE_STATE[state])}
      onClick={onClick}
      data-testid={testId}
      data-state={state}
    >
      {body}
    </button>
  ) : (
    <div className={cn(nodeClass, NODE_STATE[state])} data-testid={testId} data-state={state}>
      {body}
    </div>
  );
}

/** JSON with sorted keys, so two equal settings objects compare equal whatever their key order. */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : v));

const pluginName = (plugins: PluginEntry[], id: string) => plugins.find((p) => p.id === id)?.displayName ?? id;

export function SetupDiagram({ form, draft, site, release, job, onStage }: { form: SetupForm; draft: DraftView | null; site: Record<string, unknown>; release: ReleaseView | null; job: Job | null; onStage: (stage: DraftStage) => void }) {
  const { plugins, cdn } = useApp();
  const sourceKey = `source:${SOURCE_ID}`;
  const sourceCheck = currentCheck(draft, site, sourceKey);
  const codeCheck = currentCheck(draft, site, 'repository');
  const storageCheck = currentCheck(draft, site, 'storage-access');
  // Configured = a setting was actually entered: a preselected plugin whose settings are still its
  // schema defaults is not (only a check of them, or a changed value, counts).
  const descriptor = plugins.plugins.filter(isInstalled).find((p) => p.id === form.plugin);
  const sourceSettings = (site.sources as Array<{ settings?: Record<string, unknown> }> | undefined)?.[0]?.settings ?? {};
  const changed = descriptor
    ? stable(pruneEmpty(descriptor.configSchema, form.settings)) !== stable(pruneEmpty(descriptor.configSchema, defaultValue(descriptor.configSchema) as Record<string, unknown>))
    : Object.keys(sourceSettings).length > 0;
  const hasContent = Boolean(form.plugin && (changed || sourceCheck));
  const hasCode = Boolean(form.codeRoot);
  const hasStorage = Boolean(form.bucket && form.endpoint);
  const state = (configured: boolean, check: { ok: boolean } | null): NodeState => (!configured ? 'empty' : check ? (check.ok ? 'checked' : 'failed') : 'configured');
  const text = (configured: boolean, check: { ok: boolean } | null, what: string) => (!configured ? `Not configured yet` : check ? (check.ok ? 'Connection checked' : 'Check failed') : `${what} configured · not checked`);
  const previewRunning = job?.state === 'running';
  const prepared = release && release.available && release.preview ? release.preview : null;
  const live = release && release.available ? release.live : null;
  return (
    <section className="bg-card grid gap-4 rounded-xl border p-5 [&_h2]:text-base" aria-label="How this site works" data-testid="setup-diagram">
      <h2>How this site works</h2>
      <div className="grid gap-4 md:grid-cols-2 [&>div]:grid [&>div]:content-start [&>div]:gap-1.5">
        <div>
          <span className="text-muted-foreground text-xs font-semibold">Content</span>
          <Node
            title={!hasContent ? 'Content source' : pluginName(plugins.plugins, form.plugin)}
            detail={text(hasContent, sourceCheck, 'Source')}
            state={state(hasContent, sourceCheck)}
            onClick={() => onStage('content')}
            testId="diagram-content"
          />
        </div>
        <div>
          <span className="text-muted-foreground text-xs font-semibold">Frontend</span>
          <Node
            title={form.frontendMode === 'repository' && form.repository ? form.repository : hasCode ? 'Local code folder' : 'Website code'}
            detail={text(hasCode, codeCheck, 'Code')}
            state={state(hasCode, codeCheck)}
            onClick={() => onStage('frontend')}
            testId="diagram-frontend"
          />
          <small className="text-muted-foreground">Content is prepared with this code. Branch previews are separate.</small>
        </div>
      </div>
      <div className="grid items-stretch gap-2.5 md:grid-cols-[1fr_auto_1fr_auto_1fr]">
        <Node
          title="Content preview"
          detail={previewRunning ? `Preparing${job?.stage ? ` · ${job.stage}` : ''}…` : prepared ? `Prepared ${formatTime(prepared.at)}` : 'Not prepared yet'}
          state={previewRunning ? 'running' : prepared ? 'done' : 'empty'}
          onClick={() => onStage('preview')}
          testId="diagram-preview"
        />
        <span className="text-muted-foreground self-center" aria-hidden="true">
          →
        </span>
        <Node title="Review selection, then publish" detail="Only explicitly selected pages go live" state="empty" testId="diagram-publish" />
        <span className="text-muted-foreground self-center" aria-hidden="true">
          →
        </span>
        <Node
          title="Live website"
          detail={
            live
              ? live.pages === 0
                ? 'Prepared, no pages published'
                : `${live.pages} pages live`
              : draft?.storage
                ? 'Prepared, no pages published'
                : 'Not published yet'
          }
          state={live || draft?.storage ? 'configured' : 'empty'}
          testId="diagram-live"
        />
      </div>
      <details className={cn(disclosureClass, 'mt-4 border-t pt-3')}>
        <summary>Delivery details</summary>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 [&_dt]:text-muted-foreground">
          <dt>Storage</dt>
          <dd>
            {hasStorage ? (
              <>
                <span className={monoClass}>{form.bucket}</span> ·{' '}
                {draft?.storage ? 'prepared' : storageCheck ? (storageCheck.ok ? 'access checked' : 'check failed') : 'configured, not checked'}
              </>
            ) : (
              'Not configured yet'
            )}
          </dd>
          <dt>Cache</dt>
          <dd>{cdn.current === 'none' ? 'No cache is configured for this installation.' : `The installation’s configured cache (${cdn.providers.find((p) => p.id === cdn.current)?.displayName ?? cdn.current}).`}</dd>
        </dl>
      </details>
    </section>
  );
}
