// Pages › Technical details: the release, snapshot and code IDs (never in the main flow).
import type { ReactNode } from 'react';

import type { ReleaseView, SiteView, SourceInput } from '../../api/types';
import { formatTime } from '@/lib/format';

import { Badge } from '@/components/ui/badge';

type View = Extract<ReleaseView, { available: true }>;

/** `docs: ss_… (r2) · selected …`. */
function PinnedLine({ input }: { input: SourceInput | null | undefined }) {
  if (!input) return <span className="text-muted-foreground">none</span>;
  return (
    <>
      <span className="font-mono">{input.snapshot}</span>
      {input.revision ? (
        <>
          {' '}
          · upstream <span className="font-mono">{input.revision}</span>
        </>
      ) : null}{' '}
      · selected {formatTime(input.selected_at)}
    </>
  );
}

function Row({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <div className="grid gap-1 border-b py-2 last:border-0 sm:grid-cols-[10rem_minmax(0,1fr)]" data-testid={testId}>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

export function TechnicalDetails({ view, site }: { view: View | null; site: SiteView }) {
  const snapshotSources = site.sources.filter((s) => s.mode === 'snapshot');
  if (!view) return <p className="text-muted-foreground">Not read.</p>;
  const preview = view.preview;
  const changed = (view.blocked ?? []).filter((b) => b.code === 'SNAPSHOT_CHANGED').map((b) => b.evidence.source);
  return (
    <dl className="text-sm">
      {preview ? (
        <>
          <Row label="Preview release">
            <span className="font-mono" data-testid="preview-release">
              {preview.release}
            </span>{' '}
            · generation {preview.generation} · {formatTime(preview.at)}
          </Row>
          <Row label="Prepared from" testId="preview-inputs">
            {snapshotSources.length === 0 ? (
              'Local folders, read when the preview was prepared'
            ) : preview.inputs === null ? (
              <Badge variant="warning">Source snapshots not recorded — update the preview before publishing</Badge>
            ) : (
              <ul className="grid gap-1">
                {Object.entries(preview.inputs).map(([id, input]) => (
                  <li key={id}>
                    <strong>{id}</strong>: <PinnedLine input={input} />
                  </li>
                ))}
                {site.sources
                  .filter((s) => s.mode !== 'snapshot')
                  .map((s) => (
                    <li key={s.id}>
                      <strong>{s.id}</strong>: local folder, read when the preview was prepared
                    </li>
                  ))}
              </ul>
            )}
          </Row>
          {snapshotSources.length ? (
            <Row label="Still current" testId="preview-current">
              {changed.length ? <Badge variant="warning">Sources changed since this preview: {changed.join(', ')}</Badge> : preview.inputs === null ? <Badge variant="warning">Not recorded</Badge> : <Badge variant="neutral">Matches the selected snapshots</Badge>}
            </Row>
          ) : null}
          <Row label="Code" testId="preview-code">
            <span className="font-mono" data-testid="preview-code-release">
              {preview.code ?? 'unknown'}
            </span>
            {view.live ? (
              preview.codeCurrent ? (
                <small> · the code live runs now</small>
              ) : preview.pendingCode ? (
                <small>
                  {' '}
                  · new code waiting for its release; live runs <span className="font-mono">{view.live.code ?? 'unknown'}</span>, and pages published now go live on it
                </small>
              ) : (
                <small>
                  {' '}
                  · live now runs <span className="font-mono">{view.live.code ?? 'unknown'}</span> (PUBLISH_CODE_CHANGED until the preview is updated)
                </small>
              )
            ) : null}
          </Row>
        </>
      ) : (
        <Row label="Preview release">none</Row>
      )}
      <Row label="Live" testId="live-panel">
        {view.live ? (
          <>
            Release <span className="font-mono" data-testid="live-release-id">{view.live.release}</span> · generation {view.live.generation} · {view.live.pages ?? 'unknown number of'} page(s) · code{' '}
            <span className="font-mono" data-testid="live-code-release">
              {view.live.code ?? 'unknown'}
            </span>{' '}
            · {formatTime(view.live.at)}
            {view.live.delivery ? (
              <small>
                {' '}
                · cache update: {view.live.delivery.state}
                {view.live.delivery.pending ? ` (${view.live.delivery.pending} pending)` : ''}
              </small>
            ) : null}
          </>
        ) : (
          'No live version yet (version 1: `foliwake code prepare`).'
        )}
      </Row>
      {view.lastAttempt ? (
        <Row label="Last preview attempt" testId="last-attempt">
          {view.lastAttempt.outcome}
          {view.lastAttempt.code ? <span className="font-mono"> {view.lastAttempt.code}</span> : null} · {formatTime(view.lastAttempt.at)} · {view.lastAttempt.origin === 'dashboard' ? 'this dashboard' : 'recorded in the state database'}
        </Row>
      ) : null}
      <Row label="Undo" testId="undo-where">
        Take a live page off live from its details (Take off live…). Make an earlier version live again from History.
      </Row>
    </dl>
  );
}
