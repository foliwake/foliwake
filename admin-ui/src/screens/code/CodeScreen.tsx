// Code: the site's code from push to live. The strip (Next release → Live, Release…) comes first, then
// the release policy, then one folded Developers section. Technical data sits under Details in each
// station; the guide explains how code rollout works.
import { useCallback } from 'react';

import { useApp } from '../../app-context';
import type { SiteView } from '../../api/types';
import type { ShownRefs } from '../path/site-refs';
import { useSiteRefs } from '../path/use-site-refs';
import { ProblemNotice } from '../shared';
import { CodeStrip } from './CodeStrip';
import { Developers } from './Developers';
import { ReleasePolicy } from './ReleasePolicy';
import { RunWarnings } from './ResultSlot';
import { type CodeRollout, useCodeRollout } from './use-code-rollout';

import { Alert, AlertDescription } from '@/components/ui/alert';

function Problems({ problem, operations }: { problem: string | null; operations: string | null }) {
  return (
    <>
      {problem ? (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      ) : null}
      {operations ? (
        <Alert variant="warning" className="mb-4" data-testid="operations-problem">
          <AlertDescription>The progress of a code deploy could not be read: {operations}</AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

function shownRefs({ view, problem }: CodeRollout): ShownRefs | null | undefined {
  if (view === null) return problem === null ? undefined : null;
  return view.available ? { live: view.live?.siteRelease ?? null, preview: view.preview ?? null } : null;
}

export function CodeScreen({ site }: { site: SiteView }) {
  const app = useApp();
  const refreshStatus = useCallback(() => void app.loadStatus(site.id), [app, site.id]);
  const rollout = useCodeRollout(site.id, refreshStatus);
  useSiteRefs(site.id, !site.problem, { shown: shownRefs(rollout), reread: rollout.reread });
  return (
    <>
      <h1 className="mb-6 text-2xl leading-tight md:text-3xl">Code</h1>
      <ProblemNotice site={site} />
      <Problems problem={rollout.problem} operations={rollout.operationsProblem} />
      {site.problem ? null : <CodeStrip site={site} rollout={rollout} />}
      {site.problem ? null : <RunWarnings rollout={rollout} />}
      {site.problem ? null : <ReleasePolicy site={site} />}
      <Developers site={site} />
    </>
  );
}
