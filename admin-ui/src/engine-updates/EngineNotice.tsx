// A newer engine: one quiet line at the foot of the rail, or a warning above every screen when the running engine
// lacks a security release. Neither can be dismissed, and neither updates anything: they name the command or the notes.
import type { EngineAdvice, EngineNotice, EngineRelease } from '../api/types';
import { CopyButton } from '../components/copy-button';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { TriangleAlert } from 'lucide-react';

const dateText = (date: string): string =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

const named = ({ number, date }: EngineRelease): string => `${number} (${dateText(date)})`;

const BREAKING: Record<EngineNotice['breaking'], string> = {
  yes: ', with breaking changes',
  no: '',
  unknown: '; the releases before it may have breaking changes',
};

function Notes({ release, children }: { release: EngineRelease; children?: string }) {
  return (
    <a
      className="text-primary font-medium underline underline-offset-4"
      href={release.notes}
      target="_blank"
      rel="noreferrer"
    >
      {children ?? `Read the notes of ${release.number}`}
    </a>
  );
}

function Command({ command }: { command: string }) {
  return (
    <span className="flex flex-wrap items-center gap-x-2">
      <code className="font-mono break-words">{command}</code>
      <CopyButton text={command} label={`the command ${command}`} />
    </span>
  );
}

const BACKUP = 'It makes a backup first, without external buckets.';

function LineAdvice({ advice, security }: { advice: Extract<EngineAdvice, { kind: 'line' }>; security: boolean }) {
  const { line, brings, command } = advice;
  const lacks = security && !brings?.hasSecurity;
  return (
    <>
      <span>
        This server follows {line}.{' '}
        {brings ? `The command installs ${brings.number}. ${BACKUP}` : `No newer release of ${line} is known.`}
        {lacks ? ` No release of ${line} with the security fix is known.` : ''} Another line is a decision: see the
        notes.
      </span>
      {brings ? <Command command={command} /> : null}
    </>
  );
}

function Advice({ notice: { advice, security } }: { notice: EngineNotice }) {
  switch (advice.kind) {
    case 'update':
      return (
        <>
          <span>The command updates this server. {BACKUP}</span>
          <Command command={advice.command} />
        </>
      );
    case 'line':
      return <LineAdvice advice={advice} security={security !== null} />;
    case 'main':
      return <span>This server follows development, and its build does not contain this release.</span>;
    case 'pinned':
      return (
        <span>
          This server is pinned to <code className="font-mono break-all">{advice.to}</code>.
        </span>
      );
    case 'unknown':
      return <span>Foliwake cannot tell whether this server has it.</span>;
  }
}

/** The quiet line; what to do is folded under it. Nothing when the warning says it already. */
export function EngineNewsLine({ notice }: { notice: EngineNotice | null }) {
  if (!notice || notice.security) return null;
  const { newest, breaking, advice } = notice;
  const news =
    advice.kind === 'unknown'
      ? `There is an engine release ${named(newest)}`
      : `Engine ${named(newest)} is available${BREAKING[breaking]}`;
  return (
    <div className="text-muted-foreground grid gap-1 px-2.5 text-xs" data-testid="engine-news">
      <p>
        {news}: <Notes release={newest}>read the notes</Notes>.
      </p>
      <details>
        <summary className="focus-visible:ring-ring/50 cursor-pointer rounded-sm outline-none focus-visible:ring-[3px]">
          About this server
        </summary>
        <div className="mt-1 grid gap-1">
          <Advice notice={notice} />
        </div>
      </details>
    </div>
  );
}

/** The warning. It stays until the server runs an engine with the fix. */
export function SecurityWarning({ notice }: { notice: EngineNotice | null }) {
  if (!notice?.security) return null;
  const { newest, security, breaking } = notice;
  return (
    <Alert variant="warning" className="mb-6" role="alert" data-testid="engine-security">
      <TriangleAlert aria-hidden="true" />
      <AlertTitle>
        <h2>This server lacks a security release of the engine</h2>
      </AlertTitle>
      <AlertDescription>
        <p>
          The engine that runs here does not contain {named(security)}. The newest release is {named(newest)}
          {BREAKING[breaking]}.
        </p>
        <span className="flex flex-wrap gap-x-4">
          <Notes release={security} />
          {newest.number === security.number ? null : <Notes release={newest} />}
        </span>
        <Advice notice={notice} />
      </AlertDescription>
    </Alert>
  );
}
