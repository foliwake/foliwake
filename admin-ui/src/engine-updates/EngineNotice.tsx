// A newer engine: one quiet line at the foot of the rail, or a warning above every screen when the running engine
// lacks a security release. Neither can be dismissed, and neither updates anything: they name the command or the notes.
import type { EngineAdvice, EngineNotice, EngineRelease, EngineStatus, EngineUpdatesView } from '../api/types';
import { CopyButton } from '../components/copy-button';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { when } from '@/lib/time';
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
    <span className="flex max-w-full min-w-0 flex-wrap items-center gap-x-2">
      <code className="min-w-0 font-mono wrap-anywhere">{command}</code>
      <CopyButton text={command} label={`the command ${command}`} />
    </span>
  );
}

/** A name such as `latest` moves: what it will name when the command runs cannot be promised. */
const installs = (name: string): string =>
  `The command installs the image that ${name} names at that moment. ` +
  'It makes a backup first, without external buckets.';

function LineAdvice({ advice, security }: { advice: Extract<EngineAdvice, { kind: 'line' }>; security: boolean }) {
  const { line, newest, command } = advice;
  const lacks = security && !newest?.hasSecurity;
  return (
    <>
      <span>
        This server follows {line}.{' '}
        {newest
          ? `Its newest known release is ${newest.number}. ${installs(line)}`
          : `No newer release of ${line} is known.`}
        {lacks ? ` No release of ${line} with the security fix is known.` : ''} Another line is a decision: see the
        notes.
      </span>
      {newest ? <Command command={command} /> : null}
    </>
  );
}

function Advice({ notice: { advice, security } }: { notice: EngineNotice }) {
  switch (advice.kind) {
    case 'update':
      return (
        <>
          <span>This server follows latest. {installs('latest')}</span>
          <Command command={advice.command} />
        </>
      );
    case 'line':
      return <LineAdvice advice={advice} security={security !== null} />;
    case 'main':
      return <span>This server follows main, the development. Its build does not contain this release.</span>;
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

/** What is known when there is no newer release to name. The date is always the one of GitHub's last good answer. */
function statusText(status: EngineStatus): string {
  if (status.state === 'off') return 'The check for newer engines is off.';
  if (status.state === 'unreadable') return 'The news about newer engines cannot be read now.';
  if (status.state === 'known') return `No newer engine release as of ${when(status.asOf)}.`;
  if (status.state === 'unknown' && status.since) return `Nothing known of newer engines since ${when(status.since)}.`;
  return 'Nothing known of newer engines yet.';
}

function News({ notice, asOf }: { notice: EngineNotice; asOf: string }) {
  const { newest, breaking, advice } = notice;
  const text =
    advice.kind === 'unknown'
      ? `There is an engine release ${named(newest)}`
      : `Engine ${named(newest)} is available${BREAKING[breaking]}`;
  return (
    <>
      <p>
        {text}: <Notes release={newest}>read the notes</Notes>. As of {when(asOf)}.
      </p>
      <details>
        <summary className="focus-visible:ring-ring/50 cursor-pointer rounded-sm outline-none focus-visible:ring-[3px]">
          About this server
        </summary>
        <div className="mt-1 grid min-w-0 gap-1">
          <Advice notice={notice} />
        </div>
      </details>
    </>
  );
}

/** The quiet line at the foot of the rail. It always says how old the news is, or that there is none. */
export function EngineNewsLine({ view }: { view: EngineUpdatesView | null }) {
  if (!view || view.status.state === 'none') return null;
  const { status, notice } = view;
  return (
    <div className="text-muted-foreground grid min-w-0 gap-1 px-2.5 text-xs" data-testid="engine-news">
      {notice && status.state === 'known' ? <News notice={notice} asOf={status.asOf} /> : <p>{statusText(status)}</p>}
    </div>
  );
}

/** The warning. No click takes it away; an engine with the fix does. */
export function SecurityWarning({ view }: { view: EngineUpdatesView | null }) {
  if (view?.status.state !== 'known' || !view.notice) return null;
  const { asOf } = view.status;
  const { notice } = view;
  const { newest, breaking, security } = notice;
  if (!security) return null;
  return (
    <Alert variant="warning" className="mb-6" role="alert" data-testid="engine-security">
      <TriangleAlert aria-hidden="true" />
      <AlertTitle>
        <h2>This server lacks a security release of the engine</h2>
      </AlertTitle>
      <AlertDescription>
        <p>
          The engine that runs here does not contain {named(security)}. The newest known release is {named(newest)}
          {BREAKING[breaking]}. As of {when(asOf)}.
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
