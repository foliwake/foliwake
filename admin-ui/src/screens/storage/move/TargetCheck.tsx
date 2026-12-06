// "Check connection" and what it found: a pass, a refused permission (named, with the test files left
// behind), a variable that is not set (the check stops before it connects), a bucket that is not empty or
// holds another site, too little disk space, or a refusal of the check itself (the same storage …).
import { useEffect, useRef, type ReactNode } from 'react';

import type { CheckStorageTargetResult, StorageKind } from '../../../api/storage-types';
import { ProbeSteps } from '../ProbeSteps';
import { formatBytes } from '../summary-texts';
import { checkOutcome, failedHeadline, failedStep, fixText, missingVariable, refusalHeadline } from './check-texts';
import type { MoveDraft } from './move-draft';
import type { TargetCheck as Check } from './use-target-check';

import { ICON } from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { buttonVariants } from '@/components/ui/button';
import { clock } from '@/lib/time';
import { codeClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const BOX = 'grid gap-3 rounded-lg border p-4 text-sm';
const code = (value: string) => <code className={codeClass}>{value}</code>;

function Headline({ ok, children }: { ok: boolean; children: ReactNode }) {
  const Icon = ok ? ICON.check : ICON.danger;
  return (
    <p className="flex items-start gap-2 font-semibold">
      <Icon className={cn('mt-0.5 size-4 shrink-0', ok ? 'text-success' : 'text-destructive')} aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

function Passed({ result, siteId }: { result: CheckStorageTargetResult; siteId: string }) {
  const local = result.kind === 'local';
  return (
    <div className={cn(BOX, 'border-success/40')} role="status" data-testid="target-check" data-outcome="pass">
      <Headline ok>{local ? `Ready to receive ${siteId}` : 'Connection works'}</Headline>
      <ProbeSteps steps={result.steps} kind={result.kind} />
      {result.free !== undefined ? (
        <p>
          {formatBytes(result.free)} free; {siteId} needs about {formatBytes(result.needed ?? 0)}.
        </p>
      ) : null}
      {result.ownCopy ? <p>The bucket holds an earlier copy of {siteId}: a move goes on from it.</p> : null}
      <p className="text-muted-foreground">
        Checked {clock(new Date(result.checkedAt))}
        {result.checkedWith ? <> with {code(result.checkedWith)}</> : null}.
      </p>
    </div>
  );
}

function Leftover({ keys }: { keys: string[] | undefined }) {
  if (!keys?.length) return null;
  return (
    <p className="text-muted-foreground" data-testid="probe-leftover">
      {keys.length === 1 ? 'The test file is still there: ' : 'These test files are still there: '}
      {keys.map((key, i) => (
        <span key={key}>
          {i > 0 ? ', ' : null}
          {code(key)}
        </span>
      ))}
      . Remove {keys.length === 1 ? 'it' : 'them'} at the provider.
    </p>
  );
}

function Failed({ result, draft }: { result: CheckStorageTargetResult; draft: MoveDraft }) {
  const outcome = checkOutcome(result);
  const step = failedStep(result);
  const missing = missingVariable(result, { keyIdEnv: draft.keyIdEnv, secretEnv: draft.secretEnv });
  const context = { kind: result.kind, bucket: draft.bucket, keyIdEnv: draft.keyIdEnv, secretEnv: draft.secretEnv };
  const fix = fixText(outcome, step, context);
  return (
    <div className={cn(BOX, 'border-destructive/40')} role="alert" data-testid="target-check" data-outcome={outcome}>
      <Headline ok={false}>
        {missing ? <>{code(missing.name)} is not set on this server</> : failedHeadline(outcome, step)}
      </Headline>
      {missing ? null : <ProbeSteps steps={result.steps} kind={result.kind} />}
      {fix ? (
        <p>
          <strong>To fix:</strong> {fix}
        </p>
      ) : null}
      {missing ? (
        <p className="text-muted-foreground">Nothing was written: the check stops before it connects.</p>
      ) : null}
      <Leftover keys={result.leftover} />
    </div>
  );
}

function Refused({ check }: { check: Extract<Check, { state: 'refused' }> }) {
  return (
    <div className={cn(BOX, 'border-destructive/40')} role="alert" data-testid="target-check" data-outcome="refused">
      <Headline ok={false}>{refusalHeadline(check.refusal)}</Headline>
      <p data-code={check.refusal.code}>{check.refusal.message}</p>
    </div>
  );
}

interface TargetCheckProps {
  check: Check;
  /** The check shown belongs to an earlier draft: the fields changed since. */
  stale: boolean;
  draft: MoveDraft;
  siteId: string;
  onCheck: () => void;
}

function Result({ check, draft, siteId }: Pick<TargetCheckProps, 'check' | 'draft' | 'siteId'>) {
  if (check.state === 'refused') return <Refused check={check} />;
  if (check.state !== 'done') return null;
  if (check.result.ok) return <Passed result={check.result} siteId={siteId} />;
  return <Failed result={check.result} draft={draft} />;
}

/** Brings a new result into view: it lands below the fields, often under the fold. */
function useShowResult(check: Check) {
  const ref = useRef<HTMLDivElement>(null);
  const ran = check.state === 'done' || check.state === 'refused';
  useEffect(() => {
    if (!ran) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    ref.current?.scrollIntoView({ block: 'nearest', behavior: still ? 'auto' : 'smooth' });
  }, [check, ran]);
  return ref;
}

const HINT = {
  local: 'Checks the storage folder and the free space. Writes nothing.',
  bucket: 'Writes, reads and deletes one test file.',
};

export function TargetCheck({ check, stale, draft, siteId, onCheck }: TargetCheckProps) {
  const running = check.state === 'running';
  const ran = check.state === 'done' || check.state === 'refused';
  const ref = useShowResult(check);
  return (
    <div ref={ref} className="grid scroll-mb-4 gap-3" data-testid="target-check-block">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button
          type="button"
          className={cn(buttonVariants({ variant: 'outline' }), 'max-sm:h-11')}
          aria-disabled={running || undefined}
          onClick={() => (running ? undefined : onCheck())}
          data-testid="check-connection"
        >
          {running ? <Spinner /> : <ICON.check aria-hidden="true" />}
          {running ? 'Checking…' : ran ? 'Check again' : 'Check connection'}
        </button>
        {ran && !stale ? null : (
          <p className="text-muted-foreground text-sm">{draft.kind === 'local' ? HINT.local : HINT.bucket}</p>
        )}
      </div>
      {stale && ran ? (
        <p className="text-muted-foreground text-sm" data-testid="target-check-stale">
          The fields changed since the last check. Check again.
        </p>
      ) : (
        <Result check={check} draft={draft} siteId={siteId} />
      )}
    </div>
  );
}
