// Settings › Storage, the summary: one sentence on where the site's releases live, then only the facts of
// that kind (key variable names and whether they are set; never a value), the rest under a closed Details.
// The owner gets "Move storage…", which says plainly that moving is not available yet.
import type { ReactNode } from 'react';

import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { ICON } from '@/components/icons';
import { codeClass, disclosureClass, panelClass, reviewListClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

import { MOVE_HINT, WHO_CAN_MOVE } from './move-texts';
import type { KeyVariable, StorageSummary as Summary } from './storage-kind';

const code = (value: string) => <code className={codeClass}>{value}</code>;

function Sentence({ siteId, summary }: { siteId: string; summary: Summary }) {
  const who = `${siteId}’s releases are`;
  switch (summary.kind) {
    case 'local':
      return (
        <>
          {who} on <strong>this server’s disk</strong>.
        </>
      );
    case 'r2':
      return (
        <>
          {who} in the <strong>Cloudflare R2</strong> bucket {code(summary.bucket)}.
        </>
      );
    case 's3':
      return (
        <>
          {who} in the <strong>AWS S3</strong> bucket {code(summary.bucket)}
          {summary.region ? <> in {code(summary.region)}</> : null}.
        </>
      );
    case 'other':
      return (
        <>
          {who} on an <strong>S3-compatible service</strong>
          {summary.endpoint ? <> at {code(summary.endpoint)}</> : null}, bucket {code(summary.bucket)}.
        </>
      );
  }
}

function KeyState({ variable }: { variable: KeyVariable }) {
  if (!variable.name) return <span className="text-muted-foreground">No variable named</span>;
  const status = variable.status;
  return (
    <span className="flex flex-wrap items-center gap-2" data-key-status={status ?? 'unknown'}>
      {code(variable.name)}
      {status === 'set' ? <Badge variant="good">Set on the server</Badge> : null}
      {status === 'missing' ? <Badge variant="warning">Not set on the server</Badge> : null}
    </span>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

function Facts({ summary }: { summary: Summary }) {
  if (!summary.keys) return null;
  return (
    <dl className={reviewListClass} data-testid="storage-facts">
      {summary.kind === 'other' && summary.region ? <Row label="Region">{code(summary.region)}</Row> : null}
      {summary.keys.map((variable) => (
        <Row key={variable.label} label={`${variable.label} variable`}>
          <KeyState variable={variable} />
        </Row>
      ))}
    </dl>
  );
}

function Details({ summary, stateDir }: { summary: Summary; stateDir: string }) {
  return (
    <details className={cn(disclosureClass, '-mb-3')} data-testid="storage-details">
      <summary className="text-muted-foreground min-h-11 content-center">Details</summary>
      <dl className={reviewListClass}>
        <Row label="Endpoint">{code(summary.endpoint || 'none')}</Row>
        {summary.folder ? (
          <Row label="Folder">{code(summary.folder)}</Row>
        ) : (
          <Row label="Bucket">{code(summary.bucket)}</Row>
        )}
        {summary.kind === 'local' ? null : <Row label="Region">{code(summary.region ?? 'not set')}</Row>}
        <Row label="State folder">{code(stateDir)}</Row>
      </dl>
    </details>
  );
}

function Foot({ owner, onMove }: { owner: boolean; onMove: () => void }) {
  if (!owner) {
    return (
      <p className="text-muted-foreground flex items-start gap-2 text-sm" data-testid="storage-who-can-move">
        <ICON.access className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        {WHO_CAN_MOVE}
      </p>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <button type="button" className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')} onClick={onMove}>
        <ICON.move aria-hidden="true" />
        Move storage…
      </button>
      <p className="text-muted-foreground text-sm">{MOVE_HINT}</p>
    </div>
  );
}

interface StorageSummaryProps {
  siteId: string;
  summary: Summary;
  stateDir: string;
  owner: boolean;
  onMove: () => void;
}

export function StorageSummarySheet({ siteId, summary, stateDir, owner, onMove }: StorageSummaryProps) {
  const KindIcon = summary.kind === 'local' ? ICON.storageDisk : ICON.storageCloud;
  return (
    <section
      className={cn(panelClass, 'gap-0 p-0')}
      aria-label="Where the releases live"
      data-testid="storage-summary"
      data-kind={summary.kind}
    >
      <div className="grid gap-4 p-5">
        <div className="flex items-start gap-3">
          <span
            className="bg-muted text-muted-foreground grid size-10 shrink-0 place-items-center rounded-lg border"
            aria-hidden="true"
          >
            <KindIcon className="size-5" />
          </span>
          <p className="self-center text-base leading-snug">
            <Sentence siteId={siteId} summary={summary} />
          </p>
        </div>
        <Facts summary={summary} />
        <Details summary={summary} stateDir={stateDir} />
      </div>
      <div className="border-t px-5 py-4">
        <Foot owner={owner} onMove={onMove} />
      </div>
    </section>
  );
}
