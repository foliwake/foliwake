// The drawer of one content source (or of a new one) on the Sources screen.
import { useApp } from '../../app-context';
import {
  isInstalled,
  type Job,
  type PluginEntry,
  type RawSourceConfig,
  type SiteView,
  type SourceView,
} from '../../api/types';
import { JobRow } from '../../components/job-row';
import type { Operations } from '../../operations';
import { pluginName } from '../shared';
import { Drawer } from './Drawer';
import { SourceEditor } from './SourceEditor';
import { SourceIssues } from './SourceFacts';
import { PauseOffer, SourceSwitch } from './SourceSwitch';
import { cardJob } from './source-failure';
import { SourceTroubleshooting } from './SourceTroubleshooting';
import { pageCount, plainReason, statusParts, type View } from './source-status';

import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { reviewListClass } from '@/lib/classes';

/**
 * One source: its content and status, the source preview action, its settings, and the closed
 * "Connection and troubleshooting" disclosure. A source whose connector is disabled by
 * configuration or unavailable shows why instead of an editable form.
 */
export function SourceDrawer({
  site,
  source,
  view,
  ops,
  onClose,
  onSaved,
}: {
  site: SiteView;
  source: SourceView | null;
  view: View | null;
  ops: Operations;
  onClose: () => void;
  onSaved: (sourceId: string) => void;
}) {
  const app = useApp();
  const { plugins, sourcesAvailable } = app;
  if (!source) {
    return (
      <Drawer
        title="New content source"
        subtitle="Choose the provider, then its settings."
        closeLabel="Close new source"
        onClose={onClose}
        testId="source-drawer"
        mode="new"
      >
        <SourceEditor site={site} onCancel={onClose} onWritten={onClose} onSaved={onSaved} />
      </Drawer>
    );
  }
  const plugin = plugins.plugins.filter(isInstalled).find((p) => p.id === source.plugin);
  const anyPlugin = plugins.plugins.find((p) => p.id === source.plugin);
  const raw = site.raw.sources?.find((s) => s.id === source.id);
  const canRun = sourcesAvailable && source.states.plugin === 'installed' && !site.problem;
  const job = cardJob(ops, source) ?? undefined;
  const editable = Boolean(plugin);
  const provider = plugin ? plugin.displayName : pluginName(plugins, source.plugin);
  const status = statusParts(source, view);
  const close = () => onClose();
  return (
    <Drawer
      title={source.displayName}
      subtitle={`${provider}${view ? ` · ${pageCount(view, source.id)}` : ''}`}
      closeLabel="Close source details"
      onClose={close}
      testId="source-drawer"
      source={source.id}
      mode="source"
    >
      <DrawerContent site={site} source={source} status={status} canRun={canRun} job={job} ops={ops} />

      <SourceSwitch site={site} source={source} />

      <DrawerSettings
        site={site}
        source={source}
        raw={raw}
        editable={editable}
        anyPlugin={anyPlugin}
        close={close}
        onClose={onClose}
        onSaved={onSaved}
      />

      <SourceTroubleshooting
        site={site}
        source={source}
        view={view}
        ops={ops}
        canRun={canRun}
        plugin={plugin}
        anyPlugin={anyPlugin}
      />
    </Drawer>
  );
}

/** The content of one source in its drawer: status, page paths, issues and the source preview action. */
function DrawerContent({
  site,
  source,
  status,
  canRun,
  job,
  ops,
}: {
  site: SiteView;
  source: SourceView;
  status: ReturnType<typeof statusParts>;
  canRun: boolean;
  job: Job | undefined;
  ops: Operations;
}) {
  const { api } = useApp();
  return (
    <section className="grid min-w-0 gap-3" aria-labelledby={`drawer-content-${source.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id={`drawer-content-${source.id}`}>Content</h3>
        <Badge variant={status.badge.kind}>{status.badge.text}</Badge>
      </div>
      <p className="text-muted-foreground">
        {source.mode === 'working-folder'
          ? 'Read from its folder on the server when the preview is prepared.'
          : 'Fetched into a private copy; the preview is prepared from the latest accepted copy.'}
      </p>
      <dl className={reviewListClass} data-testid={`drawer-status-${source.id}`}>
        <div>
          <dt>Page paths</dt>
          <dd>
            {source.owns.map((o, i) => (
              <span key={o}>
                {i > 0 ? ', ' : ''}
                <code>{o}</code>
              </span>
            ))}
          </dd>
        </div>
        <div>
          <dt>Last update</dt>
          <dd>{status.content}</dd>
        </div>
        <div>
          <dt>Connection check</dt>
          <dd>{status.connection}</dd>
        </div>
      </dl>
      <SourceIssues source={source} testId={`drawer-issues-${source.id}`} syncShown={job?.state === 'failed'} />
      <PauseOffer site={site} source={source} />
      {source.mode === 'snapshot' ? (
        <>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={buttonVariants()}
              disabled={!canRun || !source.enabled || ops.runningFor(source.id) !== null}
              onClick={() => void ops.start(() => api.preview(site.id, null, [source.id]))}
            >
              Update this source’s preview
            </button>
          </div>
          <p className="text-muted-foreground text-xs">
            Updates this source’s pages in the preview. Other previewed pages remain. Live stays unchanged.
          </p>
        </>
      ) : null}
      {ops.error ? (
        <div className="bg-warning-surface rounded-lg p-3 text-sm" role="alert" data-testid="operation-error">
          <p>{ops.error}</p>
        </div>
      ) : null}
      {job ? <JobRow job={job} onCancel={(j) => void ops.cancel(j)} testId={`sync-${source.id}`} /> : null}
    </section>
  );
}

/** The settings of one source, or why they can only be changed with the CLI. */
function DrawerSettings({
  site,
  source,
  raw,
  editable,
  anyPlugin,
  close,
  onClose,
  onSaved,
}: {
  site: SiteView;
  source: SourceView;
  raw: RawSourceConfig | undefined;
  editable: boolean;
  anyPlugin: PluginEntry | undefined;
  close: () => void;
  onClose: () => void;
  onSaved: (sourceId: string) => void;
}) {
  return (
    <section className="grid min-w-0 gap-3 border-t pt-4" aria-labelledby={`drawer-settings-${source.id}`}>
      <h3 id={`drawer-settings-${source.id}`}>Settings</h3>
      {editable ? (
        <SourceEditor site={site} view={source} raw={raw} onCancel={close} onWritten={onClose} onSaved={onSaved} />
      ) : (
        <div className="grid gap-2" data-testid={`not-editable-${source.id}`}>
          <p>
            {source.states.plugin === 'disabled' ? (
              <>
                <strong>This connector is disabled by configuration</strong>, so these settings cannot be changed here.
                To use it, the operator selects the connector in the plugin registry (<code>foliwake.plugins.json</code>
                ); until then the settings can only be changed with the CLI.
              </>
            ) : (
              <>
                <strong>The plugin is not available on this server</strong>
                {anyPlugin && !isInstalled(anyPlugin) && 'reason' in anyPlugin
                  ? `: ${plainReason(anyPlugin.reason).replace(/\.$/, '')}`
                  : ''}
                . Its settings can only be changed with the CLI until a compatible plugin is installed.
              </>
            )}
          </p>
        </div>
      )}
    </section>
  );
}
