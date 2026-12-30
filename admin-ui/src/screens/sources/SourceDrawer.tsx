// The drawer of one content source (or of a new one) on the Sources screen: a status view, and Edit settings.
import { useApp } from '../../app-context';
import { isInstalled, type PluginEntry, type RawSourceConfig, type SiteView, type SourceView } from '../../api/types';
import { JobRow } from '../../components/job-row';
import type { Operations } from '../../operations';
import { pluginName } from '../shared';
import { awaitingPush } from './cli-push';
import { Drawer } from './Drawer';
import { PushEmptyState } from './PushEmptyState';
import { SourceEditor } from './SourceEditor';
import { AttentionBand, SourceLegView } from './SourceLeg';
import { sourceAttention, sourceLeg } from './source-leg';
import { AttentionAction, SourceTile } from './SourceList';
import { PauseOffer, SwitchDialog, useSwitch, verbOf } from './SourceSwitch';
import { cardJob } from './source-failure';
import { RemoveAction } from './removal/RemoveAction';
import { SourceTroubleshooting } from './SourceTroubleshooting';
import { pagesWord, pageTotal, plainReason, statusParts, type View } from './source-status';
import type { DrawerMode } from './useSourceDrawer';

import { buttonVariants } from '@/components/ui/button';
import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

interface DrawerArgs {
  site: SiteView;
  source: SourceView;
  view: View | null;
  ops: Operations;
  mode: DrawerMode;
  setMode: (mode: DrawerMode) => void;
  /** Null: not known. */
  isRemovalAllowed: boolean | null;
  onRemove: () => void;
  onClose: () => void;
  onSaved: (sourceId: string) => void;
}

/**
 * One source. Its status view: the leg and its status, what needs the reader, the pages and the last change,
 * the folded Details (facts, checks, codes), and Update, Edit settings and Pause… at the foot. Edit settings
 * is the form on demand, in the same drawer, with Back. A source whose connector is disabled by
 * configuration or unavailable says why instead of the form.
 */
export function SourceDrawer({
  site,
  source,
  view,
  ops,
  mode = 'status',
  setMode = () => undefined,
  isRemovalAllowed = null,
  onRemove = () => undefined,
  onClose,
  onSaved,
}: Pick<DrawerArgs, 'site' | 'view' | 'ops' | 'onClose' | 'onSaved'> &
  Partial<Pick<DrawerArgs, 'mode' | 'setMode' | 'isRemovalAllowed' | 'onRemove'>> & {
    source: SourceView | null;
  }) {
  if (!source) {
    return (
      <Drawer
        title="Add source"
        subtitle="Choose its type, then its settings."
        closeLabel="Close new source"
        onClose={onClose}
        testId="source-drawer"
        mode="new"
      >
        <SourceEditor site={site} onCancel={onClose} onWritten={onClose} onSaved={onSaved} />
      </Drawer>
    );
  }
  const args = { site, source, view, ops, mode, setMode, isRemovalAllowed, onRemove, onClose, onSaved };
  return mode === 'settings' ? <SettingsDrawer {...args} /> : <StatusDrawer {...args} />;
}

function SettingsDrawer({ site, source, setMode, onClose, onSaved }: DrawerArgs) {
  const { plugins } = useApp();
  const plugin = plugins.plugins.filter(isInstalled).find((p) => p.id === source.plugin);
  const anyPlugin = plugins.plugins.find((p) => p.id === source.plugin);
  const raw = site.raw.sources?.find((s) => s.id === source.id);
  return (
    <Drawer
      title={source.displayName}
      subtitle="Settings"
      closeLabel="Close source details"
      onClose={onClose}
      onBack={() => setMode('status')}
      testId="source-drawer"
      source={source.id}
      mode="settings"
    >
      <DrawerSettings
        site={site}
        source={source}
        raw={raw}
        editable={Boolean(plugin)}
        anyPlugin={anyPlugin}
        close={() => setMode('status')}
        onClose={onClose}
        onSaved={onSaved}
      />
    </Drawer>
  );
}

function StatusDrawer(args: DrawerArgs) {
  const { site, source, view, ops, setMode, isRemovalAllowed, onRemove, onClose } = args;
  const { plugins, sourcesAvailable } = useApp();
  const plugin = plugins.plugins.filter(isInstalled).find((p) => p.id === source.plugin);
  const anyPlugin = plugins.plugins.find((p) => p.id === source.plugin);
  const canRun = sourcesAvailable && source.states.plugin === 'installed' && !site.problem;
  const job = cardJob(ops, source);
  const attention = sourceAttention(source, job);
  const where = source.owns.length ? source.owns.join(', ') : pluginName(plugins, source.plugin);
  return (
    <Drawer
      title={source.displayName}
      subtitle={where}
      closeLabel="Close source details"
      onClose={onClose}
      testId="source-drawer"
      source={source.id}
      mode="source"
      lead={<SourceTile source={source} />}
      narrow
      footer={
        <>
          <StatusActions site={site} source={source} ops={ops} canRun={canRun} onEdit={() => setMode('settings')} />
          <RemoveAction source={source} isAllowed={isRemovalAllowed} onRemove={onRemove} />
        </>
      }
    >
      <div className="rounded-md border px-4 py-3.5" data-testid={`drawer-status-${source.id}`}>
        <SourceLegView leg={sourceLeg(source, view, job)} />
      </div>
      {attention ? (
        <AttentionBand
          className="rounded-md border"
          attention={attention}
          action={<AttentionAction attention={attention} onToken={() => setMode('settings')} />}
        />
      ) : null}
      <StatusFacts source={source} view={view} />
      {awaitingPush(source) ? <PushEmptyState source={source} id={`drawer-push-${source.id}`} /> : null}
      <PauseOffer site={site} source={source} />
      {ops.error ? (
        <div className="bg-warning-surface rounded-lg p-3 text-sm" role="alert" data-testid="operation-error">
          <p>{ops.error}</p>
        </div>
      ) : null}
      {job ? <JobRow job={job} onCancel={(j) => void ops.cancel(j)} testId={`sync-${source.id}`} /> : null}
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

/** Pages and the last change: two facts, the rest under Details. */
function StatusFacts({ source, view }: { source: SourceView; view: View | null }) {
  const status = statusParts(source, view);
  const pages = view ? ` (${pagesWord(pageTotal(view, source.id))})` : '';
  return (
    <dl
      className={cn(
        'grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-4 gap-y-2',
        '[&_dd]:wrap-anywhere [&_dt]:text-muted-foreground',
      )}
      data-testid={`drawer-facts-${source.id}`}
    >
      <dt>Pages</dt>
      <dd>
        {source.owns.join(', ') || 'none yet'}
        {pages}
      </dd>
      <dt>Last change</dt>
      <dd>{status.content}</dd>
    </dl>
  );
}

/** Update, Edit settings and Pause… (or Resume…) at the foot of the status view. */
function StatusActions({
  site,
  source,
  ops,
  canRun,
  onEdit,
}: {
  site: SiteView;
  source: SourceView;
  ops: Operations;
  canRun: boolean;
  onEdit: () => void;
}) {
  const { api } = useApp();
  const run = useSwitch(site, source);
  const outline = buttonVariants({ variant: 'outline' });
  const busy = ops.runningFor(source.id) !== null;
  const update = () => void ops.start(() => api.preview(site.id, null, [source.id]));
  const pausable = !(source.mode === 'working-folder' && source.enabled);
  return (
    <>
      {source.mode === 'snapshot' ? (
        <button
          type="button"
          className={outline}
          disabled={!canRun || !source.enabled || busy || awaitingPush(source)}
          onClick={update}
          data-testid={`source-update-${source.id}`}
        >
          {busy ? 'Updating…' : 'Update'}
        </button>
      ) : null}
      <button type="button" className={outline} onClick={onEdit} data-testid={`source-edit-${source.id}`}>
        Edit settings
      </button>
      {pausable ? (
        <button
          type="button"
          className={cn(textButtonClass, 'ml-auto underline')}
          disabled={run.busy}
          onClick={() => run.setAsking(true)}
          data-testid={`source-switch-${source.id}`}
        >
          {verbOf(source)}…
        </button>
      ) : null}
      {run.error ? <p className="text-destructive w-full text-xs">{run.error}</p> : null}
      <SwitchDialog source={source} run={run} verb={verbOf(source)} />
    </>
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
    <section className="grid min-w-0 gap-3" aria-labelledby={`drawer-settings-${source.id}`}>
      <h3 id={`drawer-settings-${source.id}`} className="sr-only">
        Settings
      </h3>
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
