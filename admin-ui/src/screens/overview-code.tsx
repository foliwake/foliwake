// Overview's Code card: the site's frontend next to the path
// strip, drawn as the strip's own card (PathCard): live's commit, the next release, the release
// policy, and one link out — the next release's preview while one waits, else live's commit on the
// code repository when its address is known.
import type { ReactNode } from 'react';

import type { CodeRolloutView, SiteView } from '../api/types';
import { PathCard } from './path/PathCard';

import { ICON, type Tone } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { commitUrl, fullSha, shortSha } from '@/lib/commit';

type RolloutReady = Extract<CodeRolloutView, { available: true }>;

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b py-1.5 last:border-0">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}

function codeTone(rollout: CodeRolloutView | null): Tone {
  if (rollout === null) return 'running';
  if (!rollout.available) return 'warning';
  return rollout.pending ? 'changed' : 'ok';
}

function OpenLink({ href, label, kind }: { href: string; label: string; kind: string }) {
  return (
    <Button asChild variant="outline" className="w-full md:w-fit">
      <a href={href} target="_blank" rel="noopener noreferrer" data-link={kind}>
        {label}
        <ICON.external className="size-3.5 shrink-0" aria-hidden="true" />
      </a>
    </Button>
  );
}

interface CodeLinkProps {
  code: RolloutReady;
  repository: string | null;
  previewBase: string | null;
}

/** The next release's preview while one waits, else live's commit on the repository (or nothing). */
function CodeLink({ code, repository, previewBase }: CodeLinkProps) {
  const nextReleaseShown = code.pending !== null && previewBase !== null;
  if (nextReleaseShown) return <OpenLink href={`${previewBase}/`} label="Open next release" kind="next-release" />;
  const href = commitUrl(code.live?.sourceRevision, repository);
  return href ? <OpenLink href={href} label="Open live commit" kind="live-commit" /> : null;
}

function LiveCommit({ code }: { code: RolloutReady }) {
  const full = fullSha(code.live?.sourceRevision);
  if (!full) return <>unknown</>;
  return (
    <span className="font-mono" title={full}>
      {full.slice(0, 7)}
    </span>
  );
}

function NextRelease({ code }: { code: RolloutReady }) {
  if (!code.pending) return <>none</>;
  return <Badge variant="warning">waiting · {shortSha(code.pending.sourceRevision)}</Badge>;
}

function CodeFacts({ code }: { code: RolloutReady }) {
  return (
    <>
      <Fact label="Live commit">
        <LiveCommit code={code} />
      </Fact>
      <Fact label="Next release">
        <NextRelease code={code} />
      </Fact>
      <Fact label="Release policy">{code.mode === 'manual' ? 'by hand' : 'automatic'}</Fact>
    </>
  );
}

export interface CodeCardProps {
  site: SiteView;
  rollout: CodeRolloutView | null;
  /** The preview's address (null: none public); the next release is reviewed there. */
  previewBase: string | null;
}

export function CodeCard({ site, rollout, previewBase }: CodeCardProps) {
  const code = rollout?.available ? rollout : null;
  const repository = site.raw.code.repository ?? null;
  const unavailable = rollout && !rollout.available ? `Unavailable: ${rollout.reason}` : null;
  const action = code ? <CodeLink code={code} repository={repository} previewBase={previewBase} /> : null;
  const state = code?.pending ? 'pending' : code ? 'live' : 'unknown';
  return (
    <section className="flex min-w-0" data-testid="overview-code" data-state={state} aria-label="Code">
      <PathCard title="Code" icon={ICON.code} tone={codeTone(rollout)} testId="overview-code" action={action}>
        {code ? <CodeFacts code={code} /> : <p className="text-muted-foreground">{unavailable ?? 'Reading…'}</p>}
      </PathCard>
    </section>
  );
}
