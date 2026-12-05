// The facts and diagnostics of one content source, under Details in its drawer on Sources.
import type { ReactNode } from 'react';

import type { OperatorSettings, SourceView } from '../../api/types';
import { useDisclosure, whenPrepared } from '../shared';
import type { View } from './source-status';

import { Badge } from '@/components/ui/badge';
import { disclosureClass, monoClass, reviewListClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

/** The full diagnostic text with its codes, for troubleshooting (closed by default). */
export function SourceErrors({ source }: { source: SourceView }) {
  const sync = source.states.sync;
  const check = source.states.check;
  const rows: [string, string][] = [];
  if (sync !== 'never' && 'failed' in sync) rows.push(['Latest update', sync.reason]);
  if (check !== 'never' && !check.ok)
    rows.push([
      'Connection check',
      `${check.code ?? ''}${check.message ? `${check.code ? ': ' : ''}${check.message}` : ''}`,
    ]);
  if (source.states.plugin !== 'installed' && source.states.pluginReason)
    rows.push(['Plugin', source.states.pluginReason]);
  if (rows.length === 0) return null;
  return (
    <dl className={reviewListClass} data-testid={`errors-${source.id}`}>
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd className={cn(monoClass, 'text-xs')}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Configured, connection checked, content fetched and preview prepared: four facts, never one "Connected". */
export function SourceFacts({ source, view }: { source: SourceView; view: View | null }) {
  const { check, sync, config } = source.states;
  const stale = check !== 'never' && config.revision !== null && check.configRevision !== config.revision;
  const input = view?.preview?.inputs?.[source.id] ?? null;
  return (
    <dl
      className="grid gap-1 text-xs [&>div]:grid [&>div]:grid-cols-[6rem_minmax(0,1fr)] [&>div]:gap-2 [&_dt]:text-muted-foreground"
      data-testid={`facts-${source.id}`}
    >
      <div>
        <dt>Configured</dt>
        <dd>
          {source.states.plugin === 'disabled'
            ? 'Connector disabled by configuration'
            : source.states.plugin !== 'installed'
              ? 'Plugin unavailable'
              : source.enabled
                ? 'Enabled'
                : 'Paused'}
        </dd>
      </div>
      <div>
        <dt>Connection</dt>
        <dd>
          {check === 'never'
            ? 'Not checked'
            : check.ok
              ? `Passed ${whenPrepared(check.at)}`
              : check.code === 'SOURCE_UNSUPPORTED'
                ? 'Not supported on this server'
                : `Failed ${whenPrepared(check.at)}`}
          {stale ? ' · settings changed since' : ''}
        </dd>
      </div>
      <div>
        <dt>Content</dt>
        <dd>
          {source.mode === 'working-folder'
            ? 'Read from its folder when the preview is prepared'
            : sync === 'never'
              ? 'Not fetched yet'
              : 'failed' in sync
                ? sync.selected
                  ? `Last update failed; using the copy from ${whenPrepared(sync.selected.at)}`
                  : 'Last update failed; nothing fetched'
                : `Updated ${whenPrepared(sync.at)}`}
        </dd>
      </div>
      <div>
        <dt>Preview</dt>
        <dd>
          {!view?.preview
            ? 'Not read'
            : !source.enabled
              ? 'Not prepared (paused)'
              : source.states.plugin !== 'installed'
                ? 'Not prepared (plugin unavailable)'
                : source.mode === 'snapshot'
                  ? input
                    ? `Prepared ${whenPrepared(view.preview.at)} from the copy of ${whenPrepared(input.selected_at)}`
                    : 'Not in the current preview'
                  : `Prepared ${whenPrepared(view.preview.at)}`}
        </dd>
      </div>
    </dl>
  );
}

export function SourceDetails({ id, testId, children }: { id: string; testId: string; children: ReactNode }) {
  const [open, setOpen] = useDisclosure(`source-details:${id}`);
  return (
    <details
      className={cn(disclosureClass, 'border-t pt-1')}
      data-testid={testId}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="text-primary min-h-11 content-center underline underline-offset-4">Details</summary>
      {children}
    </details>
  );
}

export function CredentialStatus({ source }: { source: SourceView }) {
  const entries = Object.entries(source.credentials);
  if (entries.length === 0) return null;
  return (
    <div
      className="grid gap-1 [&_h3]:text-xs [&_ul]:mb-3 [&_ul]:grid [&_ul]:gap-1 [&_ul]:text-xs [&_li]:flex [&_li]:flex-wrap [&_li]:items-center [&_li]:gap-2"
      data-testid={`credentials-${source.id}`}
    >
      <h3>Credential references</h3>
      <ul>
        {entries.map(([name, ref]) => (
          <li key={name}>
            <span className="text-muted-foreground">{name}</span> <code>{ref.env}</code>{' '}
            {ref.status === 'set' ? (
              <Badge variant="good">Variable set</Badge>
            ) : (
              <Badge variant="warning">Variable missing</Badge>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Operator-only settings (see the content-source plugins contract): read-only; separate operator authority is out of scope. */
export function OperatorSettingsView({ operator, sourceId }: { operator: OperatorSettings | null; sourceId: string }) {
  if (!operator || Object.keys(operator).length === 0) return null;
  const rows: [string, string][] = [];
  if (operator.allowPrivateHosts?.length) rows.push(['Private hosts allowed', operator.allowPrivateHosts.join(', ')]);
  if (operator.httpsPorts?.length) rows.push(['Extra HTTPS ports', operator.httpsPorts.join(', ')]);
  if (operator.maxDownloadBytes !== undefined) rows.push(['Download budget', `${operator.maxDownloadBytes} bytes`]);
  if (operator.maxDiskBytes !== undefined) rows.push(['Disk budget', `${operator.maxDiskBytes} bytes`]);
  for (const [k, v] of Object.entries(operator))
    if (!['allowPrivateHosts', 'httpsPorts', 'maxDownloadBytes', 'maxDiskBytes'].includes(k))
      rows.push([k, JSON.stringify(v)]);
  return (
    <div
      className="bg-muted/50 mb-4 grid gap-1 rounded-lg p-3 text-xs [&_p]:text-muted-foreground [&_ul]:list-disc [&_ul]:pl-5"
      data-testid={`operator-${sourceId}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h4>Operator settings</h4>
        <Badge variant="neutral">Operator only · read-only</Badge>
      </div>
      <ul>
        {rows.map(([k, v]) => (
          <li key={k}>
            <span className="text-muted-foreground">{k}:</span> <code>{v}</code>
          </li>
        ))}
      </ul>
      <p>
        Changed only by the operator in the configuration file (separate operator authority). Saving here keeps them
        exactly as they are.
      </p>
    </div>
  );
}
