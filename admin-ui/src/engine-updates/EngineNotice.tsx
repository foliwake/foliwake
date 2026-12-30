// A newer engine: one quiet line at the foot of the rail, or a warning above every screen when the running engine
// lacks a security release. Neither can be dismissed, and neither updates anything: they name the command or the notes.
import type { EngineAdvice, EngineNotice, EngineRelease } from '../api/types';
import { CopyButton } from '../components/copy-button';
import type { EngineNews } from './use-engine-updates';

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

/** How old the news is, when the last check of the server failed or the server does not answer. */
function Age({ news: { view, silentSince } }: { news: EngineNews }) {
  const { check, notice } = view;
  if (!notice || (check.state !== 'failed' && silentSince === null)) return null;
  const why = silentSince === null ? 'the checks since then have failed' : 'the server does not answer now';
  return <span data-testid="engine-news-age">{`As of ${when(silentSince ?? notice.asOf)}; ${why}.`}</span>;
}

/** Nothing is known any more: silence would look like good news. */
function Outdated({ since }: { since: string }) {
  return (
    <p className="text-muted-foreground px-2.5 text-xs" data-testid="engine-news-outdated">
      The check for newer engines has failed since {when(since)}. Security releases may be missing here.
    </p>
  );
}

/** The quiet line; what to do is folded under it. Nothing when the warning says it already. */
export function EngineNewsLine({ news }: { news: EngineNews | null }) {
  if (!news) return null;
  const { check, notice } = news.view;
  if (!notice) return check.state === 'failed' && check.isOutdated ? <Outdated since={check.since} /> : null;
  if (notice.security) return null;
  const { newest, breaking, advice } = notice;
  const text =
    advice.kind === 'unknown'
      ? `There is an engine release ${named(newest)}`
      : `Engine ${named(newest)} is available${BREAKING[breaking]}`;
  return (
    <div className="text-muted-foreground grid min-w-0 gap-1 px-2.5 text-xs" data-testid="engine-news">
      <p>
        {text}: <Notes release={newest}>read the notes</Notes>.
      </p>
      <Age news={news} />
      <details>
        <summary className="focus-visible:ring-ring/50 cursor-pointer rounded-sm outline-none focus-visible:ring-[3px]">
          About this server
        </summary>
        <div className="mt-1 grid min-w-0 gap-1">
          <Advice notice={notice} />
        </div>
      </details>
    </div>
  );
}

/** The warning. No click takes it away; an engine with the fix does. */
export function SecurityWarning({ news }: { news: EngineNews | null }) {
  const notice = news?.view.notice;
  if (!news || !notice?.security) return null;
  const { newest, security, breaking } = notice;
  return (
    <Alert variant="warning" className="mb-6" role="alert" data-testid="engine-security">
      <TriangleAlert aria-hidden="true" />
      <AlertTitle>
        <h2>This server lacks a security release of the engine</h2>
      </AlertTitle>
      <AlertDescription>
        <p>
          The engine that runs here does not contain {named(security)}. The newest known release is {named(newest)}
          {BREAKING[breaking]}.
        </p>
        <Age news={news} />
        <span className="flex flex-wrap gap-x-4">
          <Notes release={security} />
          {newest.number === security.number ? null : <Notes release={newest} />}
        </span>
        <Advice notice={notice} />
      </AlertDescription>
    </Alert>
  );
}
