// "Connection and troubleshooting" of one source in its drawer: checks, fetch-only and diagnostics.
import { useApp } from '../../app-context';
import type { PluginDescriptor, PluginEntry, SiteView, SourceView } from '../../api/types';
import { CheckResultView } from '../../components/save';
import type { Operations } from '../../operations';
import { SourceStatesList, checkKey } from '../shared';
import { ORIGIN_TEXT, pluginVersionText } from './PluginPicker';
import { CredentialStatus, OperatorSettingsView, SourceDetails, SourceErrors, SourceFacts } from './SourceFacts';
import type { View } from './source-status';

import { ICON } from '@/components/icons';
import { buttonVariants } from '@/components/ui/button';
import { monoClass, reviewListClass } from '@/lib/classes';

export function SourceTroubleshooting({
  site,
  source,
  view,
  ops,
  canRun,
  plugin,
  anyPlugin,
}: {
  site: SiteView;
  source: SourceView;
  view: View | null;
  ops: Operations;
  canRun: boolean;
  plugin: PluginDescriptor | undefined;
  anyPlugin: PluginEntry | undefined;
}) {
  const { api, checks, runCheck, reloadSite } = useApp();
  const key = checkKey(site.id, `source:${source.id}`);
  return (
    <SourceDetails id={`${site.id}:${source.id}`} testId={`details-${source.id}`}>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={buttonVariants({ variant: 'outline' })}
          disabled={!canRun || checks[key]?.state === 'running'}
          onClick={() => void runCheck(key, () => api.checkSource(site.id, source.id)).then(() => reloadSite())}
        >
          <ICON.check aria-hidden="true" />
          Check connection<span className="sr-only"> of {source.displayName}</span>
        </button>
        {source.mode === 'snapshot' ? (
          <button
            type="button"
            className={buttonVariants({ variant: 'outline' })}
            disabled={!canRun || !source.enabled || ops.runningFor(source.id) !== null}
            onClick={() => void ops.start(() => api.syncSource(site.id, source.id))}
          >
            <ICON.take aria-hidden="true" />
            Fetch without updating preview<span className="sr-only"> {source.displayName}</span>
          </button>
        ) : null}
      </div>
      <p className="text-muted-foreground text-xs">
        A connection check only tests access.
        {source.mode === 'snapshot'
          ? ' Fetch without updating preview only fetches the content into a private copy; it never changes the preview or live.'
          : ''}
      </p>
      <CheckResultView
        run={checks[key]}
        currentRevision={source.states.config.revision}
        testId={`check-${source.id}`}
      />
      <SourceFacts source={source} view={view} />
      <SourceErrors source={source} />
      <SourceStatesList source={source} />
      <CredentialStatus source={source} />
      <OperatorSettingsView operator={source.operator ?? null} sourceId={source.id} />
      <dl className={reviewListClass} data-testid={`technical-${source.id}`}>
        <div>
          <dt>Source ID</dt>
          <dd className={monoClass}>{source.id}</dd>
        </div>
        <div>
          <dt>Plugin</dt>
          <dd className={monoClass}>
            {source.plugin}
            {plugin
              ? ` · ${pluginVersionText(plugin)} · ${ORIGIN_TEXT[plugin.origin]}`
              : anyPlugin && 'origin' in anyPlugin && anyPlugin.origin
                ? ` · ${ORIGIN_TEXT[anyPlugin.origin]}`
                : ''}
          </dd>
        </div>
        <div>
          <dt>Configuration revision</dt>
          <dd className={monoClass}>{source.states.config.revision ?? 'not resolved'}</dd>
        </div>
      </dl>
    </SourceDetails>
  );
}
