// Settings › Storage, the summary from core (`sites.storageSummary`): one sentence on where the site's
// releases live, then only the facts of that kind (Stored, free space, account, key variable NAMES and
// whether they are set, never a value), Last check with "Check now", and the rest under a closed Details.
// An organisation admin sees the kind, Stored and Last check. The owner gets "Move storage…".
import type { ReactNode } from 'react';

import type { StorageSummary as Summary } from '../../api/storage-types';
import { CheckNowResult } from './CheckNowResult';
import { MOVE_HINT, WHO_CAN_MOVE } from './move-texts';
import { formatBytes, keyRows, keysVerdict, lastCheckFailed, lastCheckText, storedText } from './summary-texts';
import type { CheckNow } from './use-storage-summary';

import { ICON } from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { codeClass, disclosureClass, panelClass, reviewListClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const code = (value: string) => <code className={codeClass}>{value}</code>;

/** "learn’s releases are in the Cloudflare R2 bucket learn-site." — the bucket only for the owner. */
function Sentence({ summary }: { summary: Summary }) {
  const who = `${summary.site}’s releases are`;
  const bucket = summary.bucket ? <> bucket {code(summary.bucket)}</> : null;
  if (summary.kind === 'local')
    return (
      <>
        {who} on <strong>this server’s disk</strong>.
      </>
    );
  if (summary.kind === 'r2')
    return (
      <>
        {who} in <strong>Cloudflare R2</strong>
        {bucket}.
      </>
    );
  if (summary.kind === 's3') {
    const region = summary.region ? <> in {code(summary.region)}</> : null;
    return (
      <>
        {who} in <strong>AWS S3</strong>
        {bucket}
        {region}.
      </>
    );
  }
  const at = summary.endpoint ? <> at {code(summary.endpoint)}</> : null;
  return (
    <>
      {who} on <strong>an S3-compatible service</strong>
      {at}
      {summary.bucket ? ',' : null}
      {bucket}.
    </>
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

function Keys({ summary }: { summary: Summary }) {
  const rows = keyRows(summary);
  if (!rows) return null;
  const verdict = keysVerdict(rows);
  return (
    <Row label="Keys">
      <span
        className="flex flex-wrap items-center gap-2"
        data-testid="storage-keys"
        data-keys={verdict.ok ? 'set' : 'missing'}
      >
        {rows.map((row) => (
          <span key={row.label} data-key-state={row.state ?? 'none'}>
            {row.name ? (
              code(row.name)
            ) : (
              <span className="text-muted-foreground">No {row.label.toLowerCase()} variable named</span>
            )}
          </span>
        ))}
        <Badge variant={verdict.ok ? 'good' : 'warning'}>{verdict.text}</Badge>
      </span>
    </Row>
  );
}

interface LastCheckProps {
  summary: Summary;
  check: CheckNow;
  onCheckNow: (() => void) | null;
}

function LastCheck({ summary, check, onCheckNow }: LastCheckProps) {
  const running = check.state === 'running';
  return (
    <Row label="Last check">
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className={cn(lastCheckFailed(summary.lastCheck) && 'text-warning')} data-testid="storage-last-check">
          {lastCheckText(summary.lastCheck)}
        </span>
        {onCheckNow ? (
          <button
            type="button"
            className={cn(textButtonClass, 'inline-flex items-center gap-1')}
            disabled={running}
            onClick={onCheckNow}
            data-testid="storage-check-now"
          >
            {running ? <Spinner className="size-3.5" /> : null}
            {running ? 'Checking…' : 'Check now'}
          </button>
        ) : null}
      </span>
    </Row>
  );
}

function Facts(props: LastCheckProps) {
  const { summary } = props;
  return (
    <dl className={reviewListClass} data-testid="storage-facts">
      <Row label="Stored">{storedText(summary.usage)}</Row>
      {summary.freeBytes !== undefined ? <Row label="Free space">{formatBytes(summary.freeBytes)} left</Row> : null}
      {summary.accountId ? <Row label="Account">{code(summary.accountId)}</Row> : null}
      {summary.kind === 'other' && summary.region ? <Row label="Region">{code(summary.region)}</Row> : null}
      <Keys summary={summary} />
      <LastCheck {...props} />
    </dl>
  );
}

function Details({ summary, stateDir }: { summary: Summary; stateDir: string }) {
  if (summary.details !== 'shown') return null;
  const local = summary.kind === 'local';
  return (
    <details className={cn(disclosureClass, '-mb-3')} data-testid="storage-details">
      <summary className="text-muted-foreground min-h-11 content-center">Details</summary>
      <dl className={reviewListClass}>
        {local ? null : <Row label="Endpoint">{code(summary.endpoint ?? 'not set')}</Row>}
        {local ? <Row label="Folder">{code(summary.folder ?? 'unknown')}</Row> : null}
        {local ? null : <Row label="Bucket">{code(summary.bucket ?? 'unknown')}</Row>}
        {local ? null : <Row label="Region">{code(summary.region ?? 'not set')}</Row>}
        <Row label="State folder">{code(stateDir)}</Row>
      </dl>
    </details>
  );
}

function Foot({ summary, onMove }: { summary: Summary; onMove: () => void }) {
  if (summary.details !== 'shown') {
    return (
      <p className="text-muted-foreground flex items-start gap-2 text-sm" data-testid="storage-who-can-move">
        <ICON.access className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        {WHO_CAN_MOVE}
      </p>
    );
  }
  const reason = summary.canMove ? MOVE_HINT : (summary.moveUnavailable?.message ?? 'Moving is not possible now.');
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <button
        type="button"
        className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')}
        disabled={!summary.canMove}
        aria-describedby="storage-move-hint"
        onClick={onMove}
      >
        <ICON.move aria-hidden="true" />
        Move storage…
      </button>
      <p
        className="text-muted-foreground min-w-0 flex-1 basis-60 text-sm"
        id="storage-move-hint"
        data-testid="storage-move-hint"
      >
        {reason}
      </p>
    </div>
  );
}

interface StorageSummaryProps extends LastCheckProps {
  stateDir: string;
  onMove: () => void;
  /** At the top of the sheet: the result of a finished move. */
  lead?: ReactNode;
  /** At the bottom of the sheet's body: the old copy a finished move kept. */
  tail?: ReactNode;
}

export function StorageSummarySheet(props: StorageSummaryProps) {
  const { summary, stateDir, check, onCheckNow, onMove, lead, tail } = props;
  const KindIcon = summary.kind === 'local' ? ICON.storageDisk : ICON.storageCloud;
  return (
    <section
      className={cn(panelClass, 'gap-0 p-0')}
      aria-label="Where the releases live"
      data-testid="storage-summary"
      data-kind={summary.kind}
      data-details={summary.details}
    >
      <div className="grid gap-4 p-5 max-sm:p-4">
        {lead}
        <div className="flex items-start gap-3">
          <span
            className="bg-muted text-muted-foreground grid size-10 shrink-0 place-items-center rounded-lg border"
            aria-hidden="true"
          >
            <KindIcon className="size-5" />
          </span>
          <p className="self-center text-base leading-snug wrap-anywhere" data-testid="storage-sentence">
            <Sentence summary={summary} />
          </p>
        </div>
        <Facts summary={summary} check={check} onCheckNow={onCheckNow} />
        <CheckNowResult check={check} />
        <Details summary={summary} stateDir={stateDir} />
        {tail}
      </div>
      <div className="border-t px-5 py-4 max-sm:px-4">
        <Foot summary={summary} onMove={onMove} />
      </div>
    </section>
  );
}
