// Why Pages cannot publish now (§5): the server's evidence, the running jobs and this tab's selection.
// Pure: test/admin-ui/blocked-reasons.test.js runs it in node.
import type { BlockedReason, Job, ReleasePage, ReleaseView, SiteView, SourceView } from '../../api/types';

type View = Extract<ReleaseView, { available: true }>;

/** A reason from the server, or one this tab adds. */
export type PageReason =
  | BlockedReason
  | {
      code: 'NOTHING_SELECTED' | 'SELECTION_CLEARED' | 'STALE_SOURCE' | 'NOT_READ';
      message: string;
      action: string;
      evidence: Record<string, string | null>;
    };

/** Selected pages of sources whose latest update failed, unless publishing from the accepted version was chosen. */
export function staleSelectedSources(
  staleSources: SourceView[],
  selectedPages: ReleasePage[],
  useSelected: string[],
): SourceView[] {
  return staleSources.filter((s) => selectedPages.some((p) => p.source === s.id) && !useSelected.includes(s.id));
}

export interface ReasonFacts {
  site: Pick<SiteView, 'problem'>;
  view: View | null;
  runningPreview: Job | null;
  runningPublish: Job | null;
  selected: string[];
  cleared: boolean;
  staleSelected: SourceView[];
}

export function blockedReasons({
  site,
  view,
  runningPreview,
  runningPublish,
  selected,
  cleared,
  staleSelected,
}: ReasonFacts): PageReason[] {
  const reasons: PageReason[] = [];
  if (!view && !site.problem)
    reasons.push({ code: 'NOT_READ', message: 'The preview state is not read yet.', action: 'Refresh.', evidence: {} });
  for (const reason of view?.blocked ?? [])
    if (reason.code !== 'PREVIEW_RUNNING' && reason.code !== 'PUBLISH_RUNNING') reasons.push(reason);
  if (runningPreview)
    reasons.push({
      code: 'PREVIEW_RUNNING',
      message: 'A preview is being prepared.',
      action: 'Wait until it is ready, review it, then select the pages.',
      evidence: { job: runningPreview.id },
    });
  if (runningPublish) {
    // W3: a committed publication keeps its job until its own final cache refresh; the next one waits behind it
    // (unchanged queue).
    reasons.push(
      runningPublish.delivery?.state === 'pending'
        ? {
            code: 'PUBLISH_RUNNING',
            message: 'The previous publication is live; its cache update is still running.',
            action: 'Wait until the cache update is complete (shortly after the time shown above).',
            evidence: { job: runningPublish.id },
          }
        : {
            code: 'PUBLISH_RUNNING',
            message: 'A publication is in progress.',
            action: 'Wait until it finishes.',
            evidence: { job: runningPublish.id },
          },
    );
  }
  if (view?.preview && selected.length === 0) {
    reasons.push(
      cleared
        ? {
            code: 'SELECTION_CLEARED',
            message: 'The preview changed after your selection.',
            action: 'Review the pages and select them again.',
            evidence: {},
          }
        : {
            code: 'NOTHING_SELECTED',
            message: 'Nothing is selected.',
            action: 'Select the pages to publish.',
            evidence: {},
          },
    );
  }
  for (const source of staleSelected) {
    reasons.push({
      code: 'STALE_SOURCE',
      message: `The latest update of “${source.displayName}” failed.`,
      action: `Its selected pages can only be published from the previously accepted version: tick “Publish ${source.displayName} pages from the previously accepted version” below.`,
      evidence: { source: source.id },
    });
  }
  return reasons;
}
